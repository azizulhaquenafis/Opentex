// SwiftLaTeX v20022022 runs XeTeX and xdvipdfmx in separate Web Workers.
// Enhanced with:
// - Persistent IndexedDB TeX Live package & 404 cache (shared across xetex + dvipdfm + reloads)
// - Optional pre-bundled common packages archive (/engine/packages.zip) for instant TikZ/tcolorbox/etc.
// - Eager background worker pre-warming (warmCompiler)
// - Incremental /work file syncing (preserves .aux between edits just like Overleaf!)
// - Overleaf-style iterative multi-error recovery & static structural linter
import { unzipSync, strFromU8 } from 'fflate'
import { get as idbGet, set as idbSet } from 'idb-keyval'
import { fixLatexForXelatex } from './latex-autofix.js'
import { prefetchMissingPackages } from './tex-prefetch.js'

const endpoint = 'https://texlive.texlyre.org/'
const TEX_CACHE_DB_KEY = 'opentex-texcache-v1'

let engines = null
let font = null
let starterPromise = null
let idbCache = null
let idbSaveTimer = null
let lastProjectKey = null

async function loadZipBundle(url) {
  const r = await fetch(url)
  if (!r.ok) return null
  const archive = unzipSync(new Uint8Array(await r.arrayBuffer()))
  if (!archive['index.json']) return null
  const lookups = JSON.parse(strFromU8(archive['index.json']))
  const files = Object.fromEntries(
    Object.entries(archive)
      .filter(([path]) => path.startsWith('files/'))
      .map(([path, bytes]) => [path.slice(6), bytes]),
  )
  return { files, lookups }
}

async function starterResources() {
  const bundle = await loadZipBundle('/engine/starter.zip')
  if (!bundle) throw Error('Could not load the TeX starter packages.')
  return bundle
}

async function loadPersistedTexCache() {
  if (idbCache) return idbCache
  try {
    const stored = await idbGet(TEX_CACHE_DB_KEY)
    if (stored && stored.files && stored.lookups) {
      idbCache = stored
      return idbCache
    }
  } catch {
    /* ignore IndexedDB errors */
  }
  idbCache = { files: {}, lookups: {} }
  return idbCache
}

function persistNewTexCache(newCache) {
  if (!newCache || !newCache.count) return
  if (!idbCache) idbCache = { files: {}, lookups: {} }
  Object.assign(idbCache.files, newCache.files || {})
  Object.assign(idbCache.lookups, newCache.lookups || {})
  clearTimeout(idbSaveTimer)
  idbSaveTimer = setTimeout(() => {
    idbSet(TEX_CACHE_DB_KEY, idbCache).catch(() => {})
  }, 400)
}

async function loadBanglaFont() {
  if (font) return font
  const r = await fetch('/fonts/NotoSerifBengali.ttf')
  if (!r.ok) throw Error('Could not load the Bangla font.')
  font = new Uint8Array(await r.arrayBuffer())
  return font
}

class TexWorker {
  constructor(engine) {
    this.engine = engine
    this.worker = new Worker('/engine/bootstrap.js?engine=' + engine)
    this.loadedFiles = new Map() // path -> string | Uint8Array reference
    this.createdDirs = new Set()
    this.onProgress = null

    this.worker.addEventListener('message', (e) => {
      if (e.data?.cmd === 'dlprogress' && this.onProgress) {
        this.onProgress(e.data)
      }
    })

    this.ready = this.waitFor(undefined).then(async () => {
      const [starter, persisted] = await Promise.all([
        (starterPromise ??= starterResources()),
        loadPersistedTexCache(),
      ])
      await this.prime(starter)
      if (
        persisted &&
        (Object.keys(persisted.files).length ||
          Object.keys(persisted.lookups).length)
      ) {
        await this.prime(persisted)
      }
      this.worker.postMessage({ cmd: 'settexliveurl', url: endpoint })
    })
  }

  prime(bundle) {
    if (!bundle) return Promise.resolve()
    const done = this.waitFor('prime')
    this.worker.postMessage({
      cmd: 'prime',
      files: bundle.files,
      lookups: bundle.lookups,
    })
    return done
  }

  waitFor(command, allowFailed = false) {
    return new Promise((resolve, reject) => {
      const cleanup = () => {
        clearTimeout(timeout)
        this.worker.removeEventListener('message', message)
        this.worker.removeEventListener('error', error)
      }
      const message = (e) => {
        if (e.data.cmd !== command) return
        cleanup()
        if (e.data.result === 'ok') {
          resolve({ ...e.data, ok: true })
        } else if (allowFailed && e.data.status !== -254) {
          resolve({ ...e.data, ok: false })
        } else {
          reject(new Error(e.data.log || 'The TeX engine could not finish.'))
        }
      }
      const error = (e) => {
        cleanup()
        reject(new Error(e.message || 'Could not load the TeX engine.'))
      }
      const timeout = setTimeout(() => {
        cleanup()
        reject(
          new Error(
            'Compilation timed out. Check your network connection and recompile.',
          ),
        )
      }, 240000)
      this.worker.addEventListener('error', error)
      this.worker.addEventListener('message', message)
    })
  }

  /**
   * Sync project files into `/work`.
   * When `flush = false` (incremental compile of the same project), ONLY writes
   * modified files and removes deleted ones — keeping `.aux` / `.toc` / `.out`
   * intact just like Overleaf (avoids redundant 2nd passes for longtable & refs!).
   */
  syncFiles(files, flush = false) {
    if (flush) {
      this.worker.postMessage({ cmd: 'flushcache' })
      this.loadedFiles.clear()
      this.createdDirs.clear()
    } else {
      for (const prevPath of [...this.loadedFiles.keys()]) {
        if (!Object.hasOwn(files, prevPath)) {
          this.worker.postMessage({ cmd: 'removefile', url: prevPath })
          this.loadedFiles.delete(prevPath)
        }
      }
    }

    for (const [path, src] of Object.entries(files)) {
      if (!flush && this.loadedFiles.get(path) === src) continue
      const parts = path.split('/')
      for (let i = 1; i < parts.length; i++) {
        const dir = parts.slice(0, i).join('/')
        if (!this.createdDirs.has(dir)) {
          this.worker.postMessage({ cmd: 'mkdir', url: dir })
          this.createdDirs.add(dir)
        }
      }
      this.worker.postMessage({ cmd: 'writefile', url: path, src })
      this.loadedFiles.set(path, src)
    }
  }

  run(cmd, file, onProgress) {
    this.onProgress = onProgress || null
    const result = this.waitFor('compile', true).finally(() => {
      this.onProgress = null
    })
    this.worker.postMessage({ cmd: 'setmainfile', url: file })
    this.worker.postMessage({ cmd })
    return result
  }
}

/**
 * Eagerly pre-warm both WASM engines, starter.zip, IndexedDB cache,
 * NotoSerifBengali.ttf, and parallel-prefetch any uncached packages used in `files`!
 */
export function warmCompiler(files = null) {
  if (!engines) {
    engines = [new TexWorker('xetex'), new TexWorker('dvipdfm')]
  }
  loadBanglaFont().catch(() => {})
  return Promise.all(engines.map((e) => e.ready))
    .then(async () => {
      if (!files || !engines) return
      const starter = await (starterPromise ??= starterResources())
      const knownLookups = {
        ...(starter?.lookups || {}),
        ...(idbCache?.lookups || {}),
      }
      const prefetched = await prefetchMissingPackages(
        files,
        endpoint,
        knownLookups,
      )
      if (prefetched && prefetched.count && engines) {
        persistNewTexCache(prefetched)
        await Promise.all(engines.map((e) => e.prime(prefetched)))
      }
    })
    .catch(() => {})
}

export function resetCompiler() {
  for (const engine of engines || []) engine.worker.terminate()
  engines = null
  lastProjectKey = null
}

/**
 * Neutralize a single error on a specific line in an in-memory working copy
 * (NEVER mutates the user's file and NEVER changes line numbers!).
 */
function neutralizeErrorInSource(texSource, err) {
  if (typeof texSource !== 'string' || !err?.line) return null
  const lines = texSource.split('\n')
  const idx = err.line - 1
  if (idx < 0 || idx >= lines.length) return null

  const origLine = lines[idx]
  let patchedLine = origLine

  if (/Undefined control sequence/i.test(err.message)) {
    const lMatch = err.detail.match(/^l\.\d+\s*(.*)$/m)
    const prefix = lMatch ? lMatch[1] : ''
    const macroMatch = prefix.match(/(\\[a-zA-Z@]+|\\[^a-zA-Z\s])\s*$/)
    if (macroMatch) {
      const macro = macroMatch[1]
      const escaped = macro.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
      const re = new RegExp(
        escaped + (macro.length > 2 ? '(?![a-zA-Z@])' : ''),
      )
      if (re.test(origLine)) {
        patchedLine = origLine.replace(re, ' ')
      }
    }
  }

  if (
    patchedLine === origLine &&
    /File `.*' not found/i.test(err.message) &&
    /\\includegraphics/.test(origLine)
  ) {
    patchedLine = origLine.replace(
      /\\includegraphics(?:\s*\[[^\]]*\])?\s*\{[^}]*\}/,
      '\\fbox{\\texttt{Missing image}}',
    )
  }

  if (patchedLine === origLine) {
    const trimmed = origLine.trim()
    if (!trimmed || trimmed.startsWith('%')) return null
    if (/\\(?:begin|end)\{document\}/.test(origLine)) return null
    const keepEnd = origLine.match(/(\\end\{[^}]+\})/)
    const keepRowBreak = /\\\\/.test(origLine) && !keepEnd
    if (keepEnd) {
      patchedLine = keepEnd[1]
    } else if (keepRowBreak) {
      patchedLine = '% [OpenTeX error recovery]'
    } else {
      patchedLine = '% [OpenTeX error recovery] ' + origLine
    }
  }

  if (patchedLine === origLine) return null
  lines[idx] = patchedLine
  return lines.join('\n')
}

/**
 * Fast static structural LaTeX diagnostics.
 */
export function lintLatexStructure(texSource, fileName = 'main.tex') {
  if (typeof texSource !== 'string') return []
  const items = []
  const lines = texSource.replace(/\r\n?/g, '\n').split('\n')
  const envStack = []
  let inVerbatim = null

  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i]
    const code = raw.replace(/(^|[^\\])%.*/, '$1')

    if (inVerbatim) {
      if (code.includes(`\\end{${inVerbatim}}`)) inVerbatim = null
      continue
    }

    for (const m of code.matchAll(/\\(begin|end)\{([^}]+)\}/g)) {
      const kind = m[1]
      const env = m[2].trim()
      if (kind === 'begin') {
        if (/^(?:verbatim\*?|lstlisting|minted|Verbatim|comment)$/.test(env)) {
          inVerbatim = env
        } else {
          envStack.push({ env, line: i + 1 })
        }
      } else {
        if (!envStack.length) {
          items.push({
            type: 'error',
            file: fileName,
            inProject: true,
            line: i + 1,
            message: `Unexpected \\end{${env}} with no matching \\begin{${env}}`,
            detail: `l.${i + 1} ${raw.trim()}`,
          })
        } else if (envStack[envStack.length - 1].env === env) {
          envStack.pop()
        } else {
          const top = envStack[envStack.length - 1]
          const matchIdx = envStack.map((x) => x.env).lastIndexOf(env)
          if (matchIdx !== -1) {
            while (envStack.length - 1 > matchIdx) {
              const unclosed = envStack.pop()
              items.push({
                type: 'error',
                file: fileName,
                inProject: true,
                line: unclosed.line,
                message: `Unclosed environment \\begin{${unclosed.env}} (closed by \\end{${env}} on line ${i + 1})`,
                detail: `l.${unclosed.line} \\begin{${unclosed.env}}`,
              })
            }
            envStack.pop()
          } else {
            items.push({
              type: 'error',
              file: fileName,
              inProject: true,
              line: i + 1,
              message: `\\begin{${top.env}} on line ${top.line} ended by \\end{${env}}`,
              detail: `l.${i + 1} ${raw.trim()}`,
            })
          }
        }
      }
    }
  }

  for (const unclosed of envStack) {
    items.push({
      type: 'error',
      file: fileName,
      inProject: true,
      line: unclosed.line,
      message: `Unclosed environment \\begin{${unclosed.env}}`,
      detail: `l.${unclosed.line} \\begin{${unclosed.env}}`,
    })
  }
  return items
}

export async function compile(
  files,
  report,
  mainFile = 'main.tex',
  options = {},
) {
  const t0 = performance.now()
  try {
    if (options.fresh) {
      resetCompiler()
    }
    if (!engines) {
      report('Loading local XeLaTeX engine…')
      engines = [new TexWorker('xetex'), new TexWorker('dvipdfm')]
    }
    const [tex, driver] = engines
    await Promise.all([
      ...engines.map((e) => e.ready),
      loadBanglaFont(),
    ])

    const sources = { 'NotoSerifBengali.ttf': font }
    const adaptNotes = []
    for (const [path, content] of Object.entries(files)) {
      if (typeof content === 'string' && /\.tex$/i.test(path)) {
        const res = fixLatexForXelatex(content, files)
        sources[path] = res.text
        if (res.changed && res.notes.length) {
          adaptNotes.push(`${path}: ${res.notes.join(', ')}`)
        }
      } else {
        sources[path] = content
      }
    }
    if (adaptNotes.length) {
      report('Auto-adapted for XeLaTeX (' + adaptNotes.join('; ') + ')')
    }
    if (!Object.hasOwn(sources, mainFile)) {
      return {
        success: false,
        hasErrors: true,
        pdf: null,
        log: `! Main document "${mainFile}" was not found in this project.`,
        error: `Main document "${mainFile}" not found.`,
      }
    }

    const projectKey = options.projectId || mainFile
    const shouldFlush = Boolean(options.fresh) || lastProjectKey !== projectKey
    lastProjectKey = projectKey

    // Parallel HTTP/2 prefetch of any uncached TeX Live packages (TikZ, tcolorbox, etc.)
    // BEFORE launching synchronous XeTeX — cuts cold compile time by 5x-8x!
    const starter = await (starterPromise ??= starterResources())
    const knownLookups = {
      ...(starter?.lookups || {}),
      ...(idbCache?.lookups || {}),
    }
    const prefetched = await prefetchMissingPackages(
      sources,
      endpoint,
      knownLookups,
      report,
    )
    if (prefetched && prefetched.count) {
      persistNewTexCache(prefetched)
      await Promise.all([tex.prime(prefetched), driver.prime(prefetched)])
    }

    const dlReporter = ({ count, file }) => {
      report(`Caching extra TeX file (${count}: ${file})…`)
    }

    const working = { ...sources }
    tex.syncFiles(working, shouldFlush)
    report(`Running XeLaTeX on ${mainFile}…`)
    let output = await tex.run('compilelatex', mainFile, dlReporter)

    // Persist & share newly fetched TeX Live files with dvipdfm + IndexedDB
    const shareCache = async (newCache) => {
      if (!newCache || !newCache.count) return
      persistNewTexCache(newCache)
      await driver.prime(newCache).catch(() => {})
    }
    await shareCache(output.newCache)

    const collectedErrorLogs = []
    const collectedErrors = []
    const seenErrorKeys = new Set()

    const recordErrorsFromLog = (rawLog) => {
      const parsed = parseLatexLog(rawLog, files, mainFile)
      const newlyFound = []
      for (const item of parsed.items) {
        if (item.type !== 'error') continue
        const key = `${item.file}|${item.line}|${item.message}|${item.detail}`
        if (!seenErrorKeys.has(key)) {
          seenErrorKeys.add(key)
          collectedErrors.push(item)
          newlyFound.push(item)
        }
      }
      return { parsed, newlyFound }
    }

    // Overleaf Normal Mode (Stop on first error = Off):
    if (!options.stopOnFirstError && (!output.ok || !output.pdf)) {
      const MAX_RECOVERY_PASSES = 12
      const RECOVERY_DEADLINE = Date.now() + 12000
      const attemptedLines = new Set()

      let pass = 0
      while (
        (!output.ok || !output.pdf) &&
        pass < MAX_RECOVERY_PASSES &&
        Date.now() < RECOVERY_DEADLINE
      ) {
        const { newlyFound } = recordErrorsFromLog(output.log || '')
        if (output.log) {
          collectedErrorLogs.push(
            `--- Pass ${pass + 1} error ---\n` +
              (newlyFound.map((e) => e.detail).join('\n\n') || output.log),
          )
        }

        const firstErr = newlyFound.find(
          (e) => e.inProject && e.line && typeof working[e.file] === 'string',
        )
        if (!firstErr) break

        const attemptKey = `${firstErr.file}:${firstErr.line}:${pass > 0 ? firstErr.detail : 'first'}`
        if (attemptedLines.has(attemptKey)) break
        attemptedLines.add(attemptKey)

        const patched = neutralizeErrorInSource(working[firstErr.file], firstErr)
        if (!patched) break

        working[firstErr.file] = patched
        pass++
        report(
          `Found ${collectedErrors.length} ${collectedErrors.length === 1 ? 'error' : 'errors'} — scanning remaining lines…`,
        )
        tex.syncFiles(working, false)
        output = await tex.run('compilelatex', mainFile, dlReporter)
        await shareCache(output.newCache)
      }
    }

    const structuralErrors =
      !output.ok || collectedErrors.length > 0
        ? lintLatexStructure(sources[mainFile], mainFile)
        : []

    if (!output.ok || !output.pdf) {
      recordErrorsFromLog(output.log || '')
      for (const se of structuralErrors) {
        const key = `${se.file}|${se.line}|${se.message}`
        if (!seenErrorKeys.has(key)) {
          seenErrorKeys.add(key)
          collectedErrors.push(se)
        }
      }
      const combinedLog = collectedErrorLogs.length
        ? collectedErrorLogs.join('\n\n') + '\n\n' + (output.log || '')
        : output.log || 'XeLaTeX compilation failed.'
      return {
        success: false,
        hasErrors: true,
        pdf: null,
        log: combinedLog,
        collectedErrors,
        elapsedMs: Math.round(performance.now() - t0),
        error: 'Compilation failed with LaTeX errors.',
      }
    }

    // Second pass ONLY when references/citations/longtable actually require it
    // (because .aux is preserved across incremental compiles, edits skip pass 2!)
    if (
      collectedErrors.length === 0 &&
      !options.fastDraft &&
      /Rerun to get|undefined references|Citation .* undefined|Label\(s\) may have changed|Table widths have changed/i.test(
        output.log,
      )
    ) {
      report('Finalizing references & table widths (pass 2)…')
      const second = await tex.run('compilelatex', mainFile, dlReporter)
      await shareCache(second.newCache)
      if (second.ok && second.pdf) output = second
    }

    const xdvName = mainFile.toLowerCase().endsWith('.tex')
      ? mainFile.slice(0, -4) + '.xdv'
      : mainFile + '.xdv'

    // Only write changed non-tex assets + fresh XDV to dvipdfm
    const driverFiles = { [xdvName]: new Uint8Array(output.pdf) }
    for (const [path, val] of Object.entries(working)) {
      if (!path.endsWith('.tex')) driverFiles[path] = val
    }
    driver.syncFiles(driverFiles, shouldFlush)
    report('Generating PDF…')
    const pdf = await driver.run('compilepdf', xdvName, dlReporter)
    if (pdf.newCache && pdf.newCache.count) {
      persistNewTexCache(pdf.newCache)
      await tex.prime(pdf.newCache).catch(() => {})
    }

    const errorPrefix = collectedErrorLogs.length
      ? collectedErrorLogs.join('\n\n') + '\n\n--- Final recovered pass ---\n'
      : ''
    const fullLog = errorPrefix + (output.log || '') + '\n' + (pdf.log || '')
    const elapsedMs = Math.round(performance.now() - t0)

    if (!pdf.ok || !pdf.pdf) {
      return {
        success: false,
        hasErrors: true,
        pdf: null,
        log: fullLog,
        collectedErrors,
        elapsedMs,
        error: 'PDF driver failed.',
      }
    }

    return {
      success: true,
      hasErrors: Boolean(output.hasErrors || collectedErrors.length > 0),
      pdf: new Uint8Array(pdf.pdf),
      log: fullLog,
      collectedErrors,
      elapsedMs,
    }
  } catch (e) {
    for (const engine of engines || []) engine.worker.terminate()
    engines = null
    lastProjectKey = null
    throw e
  }
}

/**
 * Overleaf-style XeLaTeX log parser.
 */
export function parseLatexLog(
  rawLog,
  projectFiles = {},
  mainFile = 'main.tex',
  extraErrors = [],
) {
  const items = []
  if (Array.isArray(extraErrors) && extraErrors.length) {
    items.push(...extraErrors)
  }

  if (rawLog) {
    const lines = String(rawLog).replace(/\r\n/g, '\n').split('\n')
    const knownFiles = new Set(Object.keys(projectFiles))
    const fileStack = [mainFile]

    const resolveFile = (candidate) => {
      if (!candidate) return fileStack[fileStack.length - 1] || mainFile
      const cleaned = candidate.replace(/^\.\//, '').replace(/^\/work\//, '')
      if (knownFiles.has(cleaned)) return cleaned
      for (const f of knownFiles) {
        if (f.endsWith('/' + cleaned) || f === cleaned) return f
      }
      return cleaned
    }

    const updateFileStack = (line) => {
      for (const tok of line.matchAll(
        /\((?:\.\/|\/work\/|\/tex\/)?([^\s()"]+\.(?:tex|sty|cls|bib|bbl|aux|def|clo|cfg|fd))|\)/gi,
      )) {
        if (tok[0] === ')') {
          if (fileStack.length > 1) fileStack.pop()
        } else if (tok[1]) {
          const f = resolveFile(tok[1])
          fileStack.push(f)
        }
      }
    }

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i]

      if (/^!\s+/.test(line)) {
        const message = line.replace(/^!\s+/, '').trim()
        const detailLines = [line]
        let errLine = null
        let j = i + 1
        let hitNextError = false

        while (j < lines.length && j <= i + 25) {
          const next = lines[j]
          if (/^!\s+/.test(next)) {
            hitNextError = true
            break
          }
          detailLines.push(next)
          const lm = next.match(/^l\.(\d+)\s*(.*)$/)
          if (lm) {
            errLine = Number(lm[1])
            if (
              lines[j + 1] &&
              lines[j + 1].trim() &&
              !/^(!\s+|Overfull|Underfull|LaTeX|Package|Class|\(|---)/.test(
                lines[j + 1],
              )
            ) {
              detailLines.push(lines[j + 1])
              j++
            }
            break
          }
          if (/^\[\d+\]|^---/.test(next)) break
          j++
        }

        const activeFile = fileStack[fileStack.length - 1] || mainFile
        items.push({
          type: 'error',
          file: activeFile,
          inProject: knownFiles.has(activeFile),
          line: errLine,
          message: message || 'LaTeX Error',
          detail: detailLines.join('\n').trim(),
        })

        i = hitNextError ? j - 1 : j
        continue
      }

      if (/^Runaway argument\?/.test(line)) {
        const detailLines = [line]
        if (lines[i + 1]) detailLines.push(lines[i + 1])
        const activeFile = fileStack[fileStack.length - 1] || mainFile
        items.push({
          type: 'error',
          file: activeFile,
          inProject: knownFiles.has(activeFile),
          line: null,
          message: 'Runaway argument',
          detail: detailLines.join('\n').trim(),
        })
        continue
      }

      const fle = line.match(
        /^(?:\.\/|\/work\/)?([^\s:]+\.(?:tex|sty|cls|bib)):(\d+):\s*(.+)$/,
      )
      if (fle) {
        const f = resolveFile(fle[1])
        items.push({
          type: 'error',
          file: f,
          inProject: knownFiles.has(f),
          line: Number(fle[2]),
          message: fle[3].trim(),
          detail: [line, lines[i + 1] || ''].join('\n').trim(),
        })
        continue
      }

      const warnMatch = line.match(
        /^(LaTeX|Package\s+\S+|Class\s+\S+|LaTeX Font)\s+Warning:\s*(.*)$/i,
      )
      if (warnMatch) {
        const block = [line]
        let k = i + 1
        while (
          k < lines.length &&
          k <= i + 6 &&
          lines[k].trim() &&
          !/^(LaTeX|Package|Class|!|Overfull|Underfull|\(|---)/.test(lines[k])
        ) {
          block.push(lines[k])
          k++
        }
        const joined = block.join(' ')
        const lm = joined.match(/on input line (\d+)/i)
        const activeFile = fileStack[fileStack.length - 1] || mainFile
        items.push({
          type: 'warning',
          file: activeFile,
          inProject: knownFiles.has(activeFile),
          line: lm ? Number(lm[1]) : null,
          message: `${warnMatch[1]} Warning: ${warnMatch[2]}`.trim(),
          detail: block.join('\n').trim(),
        })
        i = k - 1
        continue
      }

      const boxMatch = line.match(
        /^(Overfull|Underfull)\s+\\[hv]box\s+.*?(?:at lines?\s+(\d+)|in paragraph at lines?\s+(\d+)|detected at line\s+(\d+))/i,
      )
      if (boxMatch) {
        const activeFile = fileStack[fileStack.length - 1] || mainFile
        items.push({
          type: 'warning',
          file: activeFile,
          inProject: knownFiles.has(activeFile),
          line: Number(boxMatch[2] || boxMatch[3] || boxMatch[4]) || null,
          message: line.trim(),
          detail: [line, lines[i + 1] || ''].join('\n').trim(),
        })
        continue
      }

      updateFileStack(line)
    }
  }

  const seen = new Set()
  const unique = items.filter((item) => {
    const key = `${item.type}|${item.file}|${item.line}|${item.message}|${item.detail.split('\n')[1] || ''}`
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
  unique.sort((a, b) => {
    if (a.type !== b.type) return a.type === 'error' ? -1 : 1
    return (a.line || 0) - (b.line || 0)
  })

  const errors = unique.filter((x) => x.type === 'error').length
  const warnings = unique.filter((x) => x.type === 'warning').length
  return { errors, warnings, items: unique }
}
