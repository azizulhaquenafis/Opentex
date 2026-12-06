// Serve the prebuilt app using only Node's standard library.
import http from 'node:http'
import { createReadStream } from 'node:fs'
import { stat } from 'node:fs/promises'
import { resolve, sep, extname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawn } from 'node:child_process'

const root = fileURLToPath(new URL('../dist/', import.meta.url))
const port = Number(process.env.OPENTEX_PORT || 5187)
const url = 'http://127.0.0.1:' + port + '/'
const types = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript',
  '.mjs': 'text/javascript',
  '.css': 'text/css',
  '.json': 'application/json',
  '.wasm': 'application/wasm',
  '.svg': 'image/svg+xml',
  '.ttf': 'font/ttf',
  '.pdf': 'application/pdf',
  '.zip': 'application/zip',
  '.txt': 'text/plain',
}
function openBrowser() {
  if (!process.argv.includes('--open')) return
  const [command, args] =
    process.platform === 'darwin'
      ? ['open', [url]]
      : process.platform === 'win32'
        ? ['rundll32', ['url.dll,FileProtocolHandler', url]]
        : ['xdg-open', [url]]
  const child = spawn(command, args, { detached: true, stdio: 'ignore' })
  child.on('error', () => console.log('Open ' + url + ' in your browser.'))
  child.unref()
}
const server = http.createServer(async (req, res) => {
  try {
    if (!['GET', 'HEAD'].includes(req.method)) {
      res.writeHead(405).end()
      return
    }
    const pathname = decodeURIComponent(new URL(req.url, url).pathname)
    const appRoute =
      pathname === '/' ||
      pathname === '/projects' ||
      pathname.startsWith('/project/')
    const file = resolve(root, '.' + (appRoute ? '/index.html' : pathname))
    if (!file.startsWith(resolve(root) + sep)) {
      res.writeHead(403).end()
      return
    }
    const info = await stat(file)
    if (!info.isFile()) throw Error('Missing asset')
    res.writeHead(200, {
      'Content-Type': types[extname(file)] || 'application/octet-stream',
      'Content-Length': info.size,
      'Cache-Control': 'no-cache',
      'X-Content-Type-Options': 'nosniff',
      'X-OpenTeX': 'local',
    })
    if (req.method === 'HEAD') res.end()
    else
      createReadStream(file)
        .on('error', () => res.destroy())
        .pipe(res)
  } catch {
    res.writeHead(404).end('File unavailable')
  }
})
server.on('error', async (error) => {
  if (error.code === 'EADDRINUSE') {
    try {
      const response = await fetch(url)
      if ((await response.text()).includes('Your Projects — OpenTeX')) {
        console.log('OpenTeX is already running at ' + url)
        openBrowser()
        return
      }
    } catch {}
  }
  console.error('Could not start OpenTeX:', error.message)
  process.exitCode = 1
})
server.listen(port, '127.0.0.1', () => {
  console.log('OpenTeX is ready at ' + url)
  openBrowser()
})
