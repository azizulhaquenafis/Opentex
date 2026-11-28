// Load the unmodified SwiftLaTeX distribution in a classic worker so its
// Emscripten filesystem and package lookup tables share this global scope.
const engineName = new URL(self.location.href).searchParams.get('engine')
if (!['xetex', 'dvipdfm'].includes(engineName))
  throw new Error('Unknown TeX engine')
importScripts('./swiftlatex' + engineName + '.js')
const dispatch = self.onmessage

// Track which TeX Live cache keys are already known/persisted by the main thread
const known200 = new Set()
const known404 = new Set()
let dlCount = 0
let lastProgressAt = 0

// Intercept synchronous TeX Live XHRs only to surface live download progress
const OrigXHR = self.XMLHttpRequest
if (OrigXHR && OrigXHR.prototype) {
  const origOpen = OrigXHR.prototype.open
  const origSend = OrigXHR.prototype.send
  OrigXHR.prototype.open = function (method, url) {
    this._otUrl = String(url || '')
    return origOpen.apply(this, arguments)
  }
  OrigXHR.prototype.send = function () {
    if (this._otUrl && this._otUrl.includes('/xetex/')) {
      dlCount++
      const now = Date.now()
      if (now - lastProgressAt > 180) {
        lastProgressAt = now
        const name = this._otUrl.split('/').pop() || 'package'
        self.postMessage({
          cmd: 'dlprogress',
          count: dlCount,
          file: name,
        })
      }
    }
    return origSend.apply(this, arguments)
  }
}

function collectNewTexCache() {
  const files = {}
  const lookups = {}
  let added = 0
  const seenFileIds = new Set()

  for (const [key, savepath] of Object.entries(texlive200_cache)) {
    if (known200.has(key)) continue
    known200.add(key)
    const fileid = savepath.startsWith(TEXCACHEROOT + '/')
      ? savepath.slice(TEXCACHEROOT.length + 1)
      : savepath
    lookups[key] = fileid
    added++
    if (!seenFileIds.has(fileid)) {
      seenFileIds.add(fileid)
      try {
        files[fileid] = FS.readFile(savepath, { encoding: 'binary' })
      } catch {
        /* ignore unreadable */
      }
    }
  }

  for (const key of Object.keys(texlive404_cache)) {
    if (known404.has(key)) continue
    known404.add(key)
    lookups[key] = null
    added++
  }

  return added > 0 ? { files, lookups, count: added } : null
}

function primeCache(files, lookups) {
  if (files) {
    for (const [name, bytes] of Object.entries(files)) {
      const fullPath = TEXCACHEROOT + '/' + name
      try {
        FS.writeFile(fullPath, bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes))
      } catch {
        /* ignore */
      }
    }
  }
  if (lookups) {
    for (const [key, name] of Object.entries(lookups)) {
      if (name === null) {
        texlive404_cache[key] = 1
        known404.add(key)
      } else {
        texlive200_cache[key] = TEXCACHEROOT + '/' + name
        known200.add(key)
      }
    }
  }
}

function compileLatexOverleafMode() {
  dlCount = 0
  prepareExecutionContext()
  const setMainFunction = cwrap('setMainEntry', 'number', ['string'])
  setMainFunction(self.mainfile)
  const status = _compileLaTeX()
  if (status === 0) {
    try {
      _compileBibtex()
    } catch {
      /* bibtex optional */
    }
  }
  const base = self.mainfile.toLowerCase().endsWith('.tex')
    ? self.mainfile.slice(0, -4)
    : self.mainfile
  const xdvPath = WORKROOT + '/' + base + '.xdv'
  let xdvBytes = null
  try {
    xdvBytes = FS.readFile(xdvPath, { encoding: 'binary' })
  } catch {
    xdvBytes = null
  }
  const newCache = collectNewTexCache()
  if (xdvBytes && xdvBytes.byteLength > 0) {
    self.postMessage(
      {
        result: 'ok',
        status,
        hasErrors: status !== 0,
        log: self.memlog,
        pdf: xdvBytes.buffer,
        newCache,
        cmd: 'compile',
      },
      [xdvBytes.buffer],
    )
  } else {
    self.postMessage({
      result: 'failed',
      status,
      hasErrors: true,
      log: self.memlog,
      newCache,
      cmd: 'compile',
    })
  }
}

function compilePdfWithCache() {
  dlCount = 0
  prepareExecutionContext()
  const setMainFunction = cwrap('setMainEntry', 'number', ['string'])
  setMainFunction(self.mainfile)
  const status = _compilePDF()
  const newCache = collectNewTexCache()
  if (status === 0) {
    const base = self.mainfile.toLowerCase().endsWith('.xdv')
      ? self.mainfile.slice(0, -4)
      : self.mainfile
    const pdfurl = WORKROOT + '/' + base + '.pdf'
    try {
      const pdfBytes = FS.readFile(pdfurl, { encoding: 'binary' })
      self.postMessage(
        {
          result: 'ok',
          status,
          log: self.memlog,
          pdf: pdfBytes.buffer,
          newCache,
          cmd: 'compile',
        },
        [pdfBytes.buffer],
      )
      return
    } catch {
      /* fall through to failed */
    }
  }
  self.postMessage({
    result: 'failed',
    status,
    log: self.memlog,
    newCache,
    cmd: 'compile',
  })
}

self.onmessage = function (event) {
  const { cmd } = event.data || {}
  if (cmd === 'prime') {
    try {
      primeCache(event.data.files, event.data.lookups)
      self.postMessage({ cmd: 'prime', result: 'ok' })
    } catch (error) {
      self.postMessage({ cmd: 'prime', result: 'failed', log: error.message })
    }
    return
  }
  if (cmd === 'removefile') {
    try {
      FS.unlink(WORKROOT + '/' + event.data.url)
    } catch {
      /* ignore */
    }
    return
  }
  if (engineName === 'xetex' && cmd === 'compilelatex') {
    compileLatexOverleafMode()
    return
  }
  if (engineName === 'dvipdfm' && cmd === 'compilepdf') {
    compilePdfWithCache()
    return
  }
  return dispatch.call(this, event)
}
