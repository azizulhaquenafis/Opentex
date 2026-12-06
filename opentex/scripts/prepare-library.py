"""Build OpenTeX's local XeTeX library from the Ubuntu Focal packages used by the SwiftLaTeX mirror."""
import concurrent.futures
import hashlib
import io
import json
from pathlib import Path
import subprocess
import sys
import tarfile
import tempfile
import zipfile

ROOT = Path(__file__).resolve().parents[1]
DEST = ROOT / 'public/engine/library'
CACHE = Path(sys.argv[1]) if len(sys.argv) > 1 else Path(tempfile.gettempdir()) / 'opentex-focal'
BASE = 'https://mirrors.edge.kernel.org/ubuntu/pool/universe/'
GROUPS = {
    'texlive-base': ('2019.20200218-1', 'base latex-base latex-recommended pictures xetex fonts-recommended'),
    'texlive-extra': ('2019.202000218-1', 'latex-extra science plain-generic publishers humanities bibtex-extra'),
    'texlive-lang': ('2019.20200218-1', 'lang-other'),
}
URLS = [f'{BASE}t/{group}/texlive-{name}_{version}_all.deb'
        for group, (version, names) in GROUPS.items() for name in names.split()]
URLS += [f'{BASE}l/lmodern/{name}_2.004.5-6_all.deb' for name in ('lmodern','fonts-lmodern')]
# Only engine-readable resources. Native binaries, manuals and sources do not run inside the WASM worker.
TREES = ('tex/latex/', 'tex/generic/', 'tex/plain/', 'tex/xelatex/', 'tex/xetex/',
         'fonts/', 'bibtex/bst/', 'bibtex/bib/', 'dvipdfmx/')
SKIP = {'.lua', '.pl', '.sh', '.bat', '.exe', '.jar', '.py', '.dtx', '.ins', '.mf', '.c', '.cpp'}

def download(url):
    path = CACHE / url.rsplit('/', 1)[-1]
    if not path.exists():
        partial = path.with_suffix('.part')
        subprocess.run(['curl', '-fLsS', '--retry', '3', '--connect-timeout', '12', url, '-o', str(partial)], check=True)
        partial.replace(path)
    expected = json.loads((ROOT/'scripts/library-checksums.json').read_text())[path.name]
    with path.open('rb') as source:
        digest = hashlib.sha256()
        for block in iter(lambda: source.read(1 << 20), b''): digest.update(block)
    if digest.hexdigest() != expected: raise ValueError('Checksum mismatch: ' + path.name)
    return path

def main():
    CACHE.mkdir(parents=True, exist_ok=True)
    DEST.mkdir(parents=True, exist_ok=True)
    with concurrent.futures.ThreadPoolExecutor(max_workers=6) as pool:
        archives = list(pool.map(download, URLS))
    names = {}
    licenses = {}
    pack = {}
    length = 0
    def flush():
        nonlocal pack, length
        if not pack: return
        buf = io.BytesIO()
        with zipfile.ZipFile(buf, 'w', zipfile.ZIP_DEFLATED, compresslevel=5) as z:
            for name, content in pack.items():
                info = zipfile.ZipInfo(name)
                info.compress_type = zipfile.ZIP_DEFLATED
                z.writestr(info, content)
        payload = buf.getvalue()
        shard = hashlib.sha256(payload).hexdigest()[:16]
        (DEST / (shard + '.zip')).write_bytes(payload)
        names.update(dict.fromkeys(pack, shard))
        pack = {}
        length = 0
    for deb in archives:
        member = next(n for n in subprocess.check_output(['ar', 't', str(deb)], text=True).splitlines() if n.startswith('data.tar'))
        with subprocess.Popen(['ar', 'p', str(deb), member], stdout=subprocess.PIPE) as proc:
            with tarfile.open(fileobj=proc.stdout, mode='r|*') as tar:
                for item in tar:
                    if not item.isfile(): continue
                    name = item.name.split('/')[-1]
                    if item.name.endswith('/copyright') and '/share/doc/' in item.name:
                        licenses[deb.name.split('_')[0]] = tar.extractfile(item).read()
                    if '/texmf-dist/' in item.name: path = item.name.split('/texmf-dist/', 1)[1]
                    elif '/texmf/' in item.name: path = item.name.split('/texmf/', 1)[1]
                    elif '/share/fonts/' in item.name: path = 'fonts/' + item.name.split('/share/fonts/',1)[1]
                    else: continue
                    if not path.startswith(TREES) or Path(name).suffix.lower() in SKIP: continue
                    if name in pack or name in names: continue
                    if length and length + item.size > 2_000_000: flush()
                    pack[name] = tar.extractfile(item).read()
                    length += item.size
        if proc.returncode: raise RuntimeError(str(deb))
        flush()
    (DEST/'catalog.json').write_text(json.dumps(names, separators=(',', ':'), sort_keys=True))
    (DEST/'SOURCES.txt').write_text('\n'.join(URLS)+'\n')
    with zipfile.ZipFile(DEST/'licenses.zip', 'w', zipfile.ZIP_DEFLATED) as z:
        for name, content in licenses.items(): z.writestr(name+'.txt', content)
    print(f'{len(names)} runtime files in {len(set(names.values()))} local bundles.')
if __name__ == '__main__':
    main()
