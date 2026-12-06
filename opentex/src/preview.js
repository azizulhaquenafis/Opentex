import workerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url'

let pdfjs
async function readDocument(options) {
  const library = await (pdfjs ??= import('pdfjs-dist'))
  library.GlobalWorkerOptions.workerSrc = workerUrl
  return library.getDocument(options).promise
}

const el = (id) => document.getElementById(id)

let doc = null
let pdfBytes = null
let pageNumber = 1
let zoom = 1
let version = 0
let renderGen = 0
let pageObserver = null
const activeTasks = new Map() // pageNum -> RenderTask
const renderedPages = new Set()

function cancelTasks() {
  for (const t of activeTasks.values()) {
    try {
      t.cancel()
    } catch {
      /* ignore */
    }
  }
  activeTasks.clear()
  renderedPages.clear()
  if (pageObserver) {
    pageObserver.disconnect()
    pageObserver = null
  }
}

function updateControls() {
  const input = el('page-input')
  if (input && document.activeElement !== input) {
    input.value = doc ? String(pageNumber) : '–'
  }
  const pagesEl = el('pages')
  if (pagesEl) pagesEl.textContent = doc ? String(doc.numPages) : '–'
  const zoomEl = el('zoom')
  if (zoomEl) zoomEl.textContent = Math.round(zoom * 100) + '%'

  const states = {
    prev: !doc || pageNumber <= 1,
    next: !doc || pageNumber >= doc.numPages,
    minus: !doc || zoom <= 0.5,
    plus: !doc || zoom >= 2.5,
    fit: !doc,
    download: !pdfBytes,
  }
  for (const [act, disabled] of Object.entries(states)) {
    document
      .querySelectorAll(`[data-act="${act}"]`)
      .forEach((btn) => (btn.disabled = disabled))
  }
}

async function renderSinglePage(p, wrap, targetWidth, gen) {
  if (!doc || gen !== renderGen || renderedPages.has(p) || activeTasks.has(p)) {
    return
  }
  renderedPages.add(p)
  try {
    const page = await doc.getPage(p)
    if (gen !== renderGen || !doc) return

    const dpr = Math.min(window.devicePixelRatio || 1, 2)
    const baseVp = page.getViewport({ scale: 1 })
    const scale = (targetWidth / baseVp.width) * dpr
    const viewport = page.getViewport({ scale })

    const canvas = document.createElement('canvas')
    canvas.width = Math.ceil(viewport.width)
    canvas.height = Math.ceil(viewport.height)
    canvas.setAttribute(
      'aria-label',
      `PDF preview, page ${p} of ${doc.numPages}`,
    )

    const task = page.render({ canvas, viewport })
    activeTasks.set(p, task)
    await task.promise
    if (gen !== renderGen) return
    activeTasks.delete(p)
    wrap.style.minHeight = ''
    wrap.replaceChildren(canvas)
    renderedPages.add(p)
  } catch (e) {
    if (gen !== renderGen) return
    renderedPages.delete(p)
    activeTasks.delete(p)
    if (e?.name !== 'RenderingCancelledException') {
      console.warn('PDF page render error:', e)
    }
  }
}

/**
 * Overleaf-style virtualized PDF layout:
 * Immediately mounts exact-height page frames for all N pages in ~5ms, preserves
 * scroll position on recompile, and lazily renders visible pages (+1 buffer) first!
 */
async function layoutAndRenderPages() {
  cancelTasks()
  const gen = ++renderGen
  const container = el('pages-container')
  const area = el('paper-area')
  if (!doc || !container || !area) return

  const style = getComputedStyle(area)
  const availWidth =
    area.clientWidth -
    parseFloat(style.paddingLeft) -
    parseFloat(style.paddingRight)
  if (availWidth <= 0) return

  const targetWidth = Math.max(200, Math.min(availWidth, 920) * zoom)
  const prevScrollTop = area.scrollTop

  // Measure page 1 aspect ratio immediately so placeholders match exact paper size
  const firstPage = await doc.getPage(1)
  if (gen !== renderGen) return
  const baseVp = firstPage.getViewport({ scale: 1 })
  const estHeight = Math.round(targetWidth * (baseVp.height / baseVp.width))

  const wraps = []
  for (let p = 1; p <= doc.numPages; p++) {
    const wrap = document.createElement('div')
    wrap.className = 'pdf-page-wrap'
    wrap.dataset.page = String(p)
    wrap.style.width = targetWidth + 'px'
    wrap.style.minHeight = estHeight + 'px'
    wraps.push(wrap)
  }

  container.replaceChildren(...wraps)
  if (prevScrollTop > 0) {
    area.scrollTop = Math.min(prevScrollTop, area.scrollHeight)
  }

  // Lazy-render pages entering or near the viewport (~600px margin)
  pageObserver = new IntersectionObserver(
    (entries) => {
      if (gen !== renderGen) return
      for (const entry of entries) {
        if (!entry.isIntersecting) continue
        const p = Number(entry.target.dataset.page)
        renderSinglePage(p, entry.target, targetWidth, gen)
      }
    },
    { root: area, rootMargin: '600px 0px' },
  )
  for (const w of wraps) pageObserver.observe(w)

  // Eagerly render current page + neighbor immediately without waiting for observer tick
  syncCurrentPageFromScroll()
  const initialTargets = [
    pageNumber,
    pageNumber + 1,
    pageNumber - 1,
  ].filter((n) => n >= 1 && n <= doc.numPages)
  await Promise.all(
    initialTargets.map((n) =>
      renderSinglePage(n, wraps[n - 1], targetWidth, gen),
    ),
  )
}

function syncCurrentPageFromScroll() {
  if (!doc) return
  const area = el('paper-area')
  const container = el('pages-container')
  if (!area || !container) return
  const wraps = container.querySelectorAll('.pdf-page-wrap')
  if (!wraps.length) return

  const midY = area.scrollTop + area.clientHeight * 0.35
  let best = 1
  for (const w of wraps) {
    if (w.offsetTop <= midY) best = Number(w.dataset.page)
  }
  if (best !== pageNumber) {
    pageNumber = best
    updateControls()
  }
}

function scrollToPage(target) {
  if (!doc) return
  const clamped = Math.max(1, Math.min(doc.numPages, target))
  pageNumber = clamped
  updateControls()
  const wrap = el('pages-container')?.querySelector(
    `.pdf-page-wrap[data-page="${clamped}"]`,
  )
  if (wrap) {
    wrap.scrollIntoView({ behavior: 'smooth', block: 'start' })
  }
}

export async function showPdf(bytes, preserveState = false) {
  const id = ++version
  ++renderGen
  cancelTasks()

  const previous = doc
  doc = null
  pdfBytes = bytes || null
  if (!preserveState) {
    pageNumber = 1
    zoom = 1
  }
  updateControls()

  const container = el('pages-container')
  const empty = el('empty')
  if (!bytes) {
    container?.replaceChildren()
    if (empty) empty.hidden = false
    await previous?.loadingTask.destroy()
    return
  }
  if (empty) empty.hidden = true

  await previous?.loadingTask.destroy()
  if (id !== version) return

  const loaded = await readDocument({
    data: bytes.slice(),
    isEvalSupported: false,
    useSystemFonts: true,
    standardFontDataUrl: '/pdfjs/standard_fonts/',
    cMapUrl: '/pdfjs/cmaps/', cMapPacked: true,
    wasmUrl: '/pdfjs/wasm/', iccUrl: '/pdfjs/iccs/',
  })

  if (id !== version) {
    await loaded.loadingTask.destroy()
    return
  }

  doc = loaded
  if (pageNumber > doc.numPages) pageNumber = doc.numPages
  updateControls()
  await layoutAndRenderPages()
}

export function pdfAction(act, name, value) {
  if (act === 'download') {
    if (!pdfBytes) return
    const url = URL.createObjectURL(
      new Blob([pdfBytes], { type: 'application/pdf' }),
    )
    const a = document.createElement('a')
    a.href = url
    a.download = (name || 'document') + '.pdf'
    a.click()
    setTimeout(() => URL.revokeObjectURL(url), 1000)
    return
  }
  if (!doc) return
  if (act === 'prev') {
    scrollToPage(pageNumber - 1)
    return
  }
  if (act === 'next') {
    scrollToPage(pageNumber + 1)
    return
  }
  if (act === 'goto') {
    const n = parseInt(value, 10)
    if (!Number.isNaN(n)) scrollToPage(n)
    else updateControls()
    return
  }
  if (act === 'rerender') {
    layoutAndRenderPages()
    return
  }
  if (act === 'fit') {
    zoom = 1
  } else if (act === 'plus') {
    zoom = Math.min(2.5, Math.round((zoom + 0.2) * 100) / 100)
  } else if (act === 'minus') {
    zoom = Math.max(0.5, Math.round((zoom - 0.2) * 100) / 100)
  }
  updateControls()
  layoutAndRenderPages()
}

export async function renderAssetPdf(bytes, targetEl) {
  const loaded = await readDocument({
    data: bytes.slice(),
    isEvalSupported: false,
    useSystemFonts: true,
    standardFontDataUrl: '/pdfjs/standard_fonts/',
    cMapUrl: '/pdfjs/cmaps/', cMapPacked: true,
    wasmUrl: '/pdfjs/wasm/', iccUrl: '/pdfjs/iccs/',
  })
  try {
    const page = await loaded.getPage(1)
    const baseVp = page.getViewport({ scale: 1 })
    const maxW = Math.min(560, Math.max(260, targetEl.clientWidth - 40))
    const dpr = Math.min(window.devicePixelRatio || 1, 2)
    const vp = page.getViewport({ scale: (maxW / baseVp.width) * dpr })
    const canvas = document.createElement('canvas')
    canvas.className = 'asset-pdf-canvas'
    canvas.width = Math.ceil(vp.width)
    canvas.height = Math.ceil(vp.height)
    canvas.style.width = Math.min(maxW, baseVp.width) + 'px'
    await page.render({ canvas, viewport: vp }).promise
    return { canvas, numPages: loaded.numPages }
  } finally {
    await loaded.loadingTask.destroy()
  }
}

let resizeTimer
const areaEl = el('paper-area')
if (areaEl) {
  new ResizeObserver(() => {
    clearTimeout(resizeTimer)
    resizeTimer = setTimeout(() => {
      if (doc && !areaEl.hidden) layoutAndRenderPages()
    }, 90)
  }).observe(areaEl)

  areaEl.addEventListener('scroll', () => {
    syncCurrentPageFromScroll()
  })
}
