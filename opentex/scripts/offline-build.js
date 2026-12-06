import { createHash } from 'node:crypto'
import { readdirSync, readFileSync, writeFileSync, cpSync } from 'node:fs'
import { join } from 'node:path'

function files(root, relative = '') {
  return readdirSync(join(root, relative), { withFileTypes: true })
    .flatMap((entry) => {
      const path = join(relative, entry.name)
      return entry.isDirectory() ? files(root, path) : [path]
    })
    .sort()
}

export function offlineBuild() {
  return {
    name: 'opentex-offline',
    apply: 'build',
    closeBundle() {
      for (const group of ['cmaps', 'wasm', 'standard_fonts', 'iccs']) {
        cpSync('node_modules/pdfjs-dist/' + group, 'dist/pdfjs/' + group, {
          recursive: true,
        })
      }
      const hash = createHash('sha256')
      const paths = files('dist').filter(
        (p) => p !== 'sw.js' && !p.startsWith('.'),
      )
      for (const path of paths)
        hash.update(path).update(readFileSync(join('dist', path)))
      const worker = readFileSync('scripts/offline-worker.js', 'utf8')
      const id = hash.update(worker).digest('hex').slice(0, 20)
      writeFileSync(
        'dist/sw.js',
        worker
          .replace('__CACHE__', JSON.stringify('opentex-offline-' + id))
          .replace('__FILES__', JSON.stringify(paths.map((p) => '/' + p))),
      )
    },
  }
}
