// The Emscripten worker exposes the virtual filesystem and kpathsea lookup caches.
const engineName = self.engineName
if (!['xetex', 'dvipdfm'].includes(engineName))
  throw Error('Unknown TeX engine')
importScripts('./fflate.js', './swiftlatex' + engineName + '.js')
const dispatch = self.onmessage
let catalog
const shards = new Map()
const extensions = {
  3: ['.tfm'],
  4: ['.afm'],
  6: ['.bib'],
  7: ['.bst'],
  10: ['.fmt'],
  11: ['.map'],
  20: ['.ofm', '.tfm'],
  23: ['.ovf', '.vf'],
  26: ['.tex'],
  32: ['.pfb', '.pfa'],
  33: ['.vf'],
  36: ['.ttf', '.ttc'],
  41: ['.tec'],
  44: ['.enc'],
  47: ['.otf'],
}

function loadShard(id) {
  if (shards.has(id)) return shards.get(id)
  // The wasm callback is synchronous. Only the worker blocks on a local asset.
  const req = new XMLHttpRequest()
  req.open('GET', '/engine/library/' + id + '.zip', false)
  req.responseType = 'arraybuffer'
  req.send()
  if (req.status !== 200) throw Error('Local TeX library is incomplete: ' + id)
  const files = fflate.unzipSync(new Uint8Array(req.response))
  if (shards.size >= 3) shards.delete(shards.keys().next().value)
  shards.set(id, files)
  return files
}

self.lookupLocalTeX = function (format, requested) {
  const key = format + '/' + requested
  if (requested === 'xetexfontlist.txt' && engineName === 'xetex')
    return allocate(
      intArrayFromString(TEXCACHEROOT + '/xetexfontlist.txt'),
      'i8',
      ALLOC_NORMAL,
    )
  const suffixes = extensions[format] || []
  const names = [requested, ...suffixes.map((ext) => requested + ext)]
  for (const name of names) {
    if (!Object.hasOwn(catalog, name)) continue
    // A request for Type 1 fonts or a CMap must not return a native font/TFM.
    if (
      (format === 32 || format === 47 || format === 3 || format === 36) &&
      !suffixes.some((ext) => name.toLowerCase().endsWith(ext))
    )
      continue
    const dest = TEXCACHEROOT + '/' + name
    if (!FS.analyzePath(dest).exists)
      FS.writeFile(dest, loadShard(catalog[name])[name])
    texlive200_cache[key] = dest
    return allocate(intArrayFromString(dest), 'i8', ALLOC_NORMAL)
  }
  texlive404_cache[key] = 1
  return 0
}

async function initialize(legacy) {
  const [bundle, index, fontList] = await Promise.all([
    fetch('/engine/starter.zip').then((r) => {
      if (!r.ok) throw Error('Starter archive unavailable')
      return r.arrayBuffer()
    }),
    fetch('/engine/library/catalog.json').then((r) => r.json()),
    engineName === 'xetex'
      ? fetch('/engine/xetexfontlist.txt').then((r) => r.text())
      : null,
  ])
  catalog = index
  if (fontList) FS.writeFile(TEXCACHEROOT + '/xetexfontlist.txt', fontList)
  const starter = fflate.unzipSync(new Uint8Array(bundle), {
    filter: (entry) => engineName === 'xetex' || !entry.name.endsWith('.fmt'),
  })
  const lookups = JSON.parse(fflate.strFromU8(starter['index.json']))
  for (const [path, bytes] of Object.entries(starter)) {
    if (path.startsWith('files/'))
      FS.writeFile(TEXCACHEROOT + '/' + path.slice(6), bytes)
  }
  for (const [key, name] of Object.entries(lookups)) {
    if (name && Object.hasOwn(starter, 'files/' + name))
      texlive200_cache[key] = TEXCACHEROOT + '/' + name
  }
  for (const [key, name] of Object.entries(legacy?.lookups || {})) {
    if (
      !name ||
      name.includes('/') ||
      !Object.hasOwn(legacy.files || {}, name) ||
      Object.hasOwn(lookups, key) ||
      Object.hasOwn(catalog, name)
    )
      continue
    const path = TEXCACHEROOT + '/' + name
    FS.writeFile(path, legacy.files[name])
    texlive200_cache[key] = path
  }
}

let lastBibInputs = null
function readText(path) {
  return FS.analyzePath(path).exists
    ? FS.readFile(path, { encoding: 'utf8' })
    : ''
}
function compileWithBibliography() {
  prepareExecutionContext()
  cwrap('setMainEntry', 'number', ['string'])(self.mainfile)
  const base = WORKROOT + '/' + self.mainfile.replace(/\.tex$/i, '')
  const xdv = base + '.xdv'
  if (FS.analyzePath(xdv).exists) FS.unlink(xdv)
  const status = _compileLaTeX()
  let bibliographyChanged = false
  if (status === 0) {
    const aux = readText(base + '.aux')
    // Ignore ordinary label changes; BibTeX reads citation and bibliography
    // directives in the main auxiliary file and any included auxiliary files.
    const pending = [aux],
      seen = new Set(),
      directives = []
    while (pending.length) {
      const current = pending.pop()
      for (const line of current.split('\n')) {
        if (/^\\(?:citation|bibdata|bibstyle)\{/.test(line))
          directives.push(line)
        const nested = /^\\@input\{([^}]+)\}/.exec(line)
        if (nested && !seen.has(nested[1])) {
          seen.add(nested[1])
          pending.push(readText(WORKROOT + '/' + nested[1]))
        }
      }
    }
    const inputs = directives.join('\n')
    if (inputs.includes('\\bibdata{') && inputs !== lastBibInputs) {
      const previous = readText(base + '.bbl')
      _compileBibtex()
      bibliographyChanged = previous !== readText(base + '.bbl')
      lastBibInputs = inputs
    }
  }
  const bytes = FS.analyzePath(xdv).exists ? FS.readFile(xdv) : null
  self.postMessage(
    {
      cmd: 'compile',
      result: bytes?.length ? 'ok' : 'failed',
      status,
      hasErrors: status !== 0,
      bibliographyChanged,
      log: self.memlog,
      pdf: bytes?.buffer,
    },
    bytes?.length ? [bytes.buffer] : [],
  )
}

self.onmessage = async function (event) {
  const { cmd } = event.data
  if (cmd === 'initialize') {
    try {
      await initialize(event.data.legacy)
      self.postMessage({ cmd, result: 'ok' })
    } catch (e) {
      self.postMessage({ cmd, result: 'failed', log: e.message })
    }
    return
  }
  if (
    cmd === 'flushcache' ||
    ((cmd === 'writefile' || cmd === 'removefile') &&
      /\.(bib|bst)$/i.test(event.data.url))
  )
    lastBibInputs = null
  if (cmd === 'compilelatex' && engineName === 'xetex') {
    compileWithBibliography()
    return
  }
  if (cmd === 'removefile') {
    const path = WORKROOT + '/' + event.data.url
    if (FS.analyzePath(path).exists) FS.unlink(path)
    return
  }
  dispatch.call(self, event)
}
