/**
 * Automatic LaTeX formatting & XeLaTeX compatibility auto-fixer.
 *
 * Fixes common LuaLaTeX / pdfLaTeX / ChatGPT / Overleaf paste issues automatically:
 * - Strips surrounding markdown ```latex ... ``` fences
 * - Removes invisible BOM / zero-width junk while preserving Bangla ZWNJ/ZWJ
 * - Adapts LuaLaTeX-only babel (`bidi=basic`, `provide=*`, `\babelprovide`, `\babelfont`)
 * - Safely handles `\IfFontExistsTF{Kalpurush}{...}{...}` font-fallback chains
 *   (and loads `\usepackage{fontspec}` right after `\documentclass` so `\IfFontExistsTF`
 *   is ALWAYS defined!)
 * - Maps unavailable system fonts (Noto Serif Bengali, Kalpurush, SolaimanLipi, etc.)
 *   to bundled `NotoSerifBengali.ttf` with `AutoFakeBold` & `AutoFakeSlant`
 * - Never injects `%` comments inline inside `{...}` brace groups
 * - Removes LuaTeX-only options/packages (`Renderer=HarfBuzz`, `luatextra`, `latexbangla`)
 * - Removes conflicting pdfLaTeX `inputenc` / `T1 fontenc` when using XeLaTeX + Bangla
 * - Cleanly indents LaTeX environments while preserving verbatim/code blocks
 */

const BANGLA_RE = /[\u0980-\u09FF]/
const BANGLA_FONT_NAMES = new Set([
  'noto serif bengali',
  'noto sans bengali',
  'kalpurush',
  'solaimanlipi',
  'siyam rupali',
  'hind siliguri',
  'lohit bengali',
  'freeserif',
  'freesans',
  'nikosh',
  'nikoshban',
  'vrinda',
  'shonar bangla',
  'akaash',
  'mukti',
  'mukti narrow',
  'adorsholipi',
  'bensen',
  'bensenhandwriting',
  'likhan',
  'rupali',
  'mitra',
  'mitra mono',
  'bangla',
  'nirmala ui',
  'kohinoor bangla',
  'tiro bangla',
  'anek bangla',
  'galada',
  'baloo da 2',
  'mina',
  'atma',
  'charukola',
])

const UNAVAILABLE_LATIN_FONTS = new Set([
  'noto serif',
  'noto sans',
  'noto sans mono',
  'times new roman',
  'arial',
  'calibri',
  'cambria',
  'georgia',
  'helvetica',
  'garamond',
  'palatino',
  'dejavu serif',
  'dejavu sans',
  'liberation serif',
  'liberation sans',
  'roboto',
  'inter',
  'open sans',
  'lato',
  'source serif pro',
  'source serif 4',
  'source sans pro',
  'source sans 3',
  'eb garamond',
  'libertinus serif',
  'charis sil',
  'gentium plus',
])

const VERBATIM_ENVS = new Set([
  'verbatim',
  'verbatim*',
  'lstlisting',
  'minted',
  'Verbatim',
  'BVerbatim',
  'LVerbatim',
  'filecontents',
  'filecontents*',
  'comment',
])

const BANGLA_FONT_SPEC =
  '[Script=Bengali, AutoFakeBold=2.5, AutoFakeSlant=0.2]{NotoSerifBengali.ttf}'

/**
 * Strip markdown code fences and normalize invisible characters (preserving Bangla ZWNJ/ZWJ).
 */
export function cleanRawPaste(raw) {
  let text = String(raw || '')
  const notes = []

  text = text.replace(/\r\n?/g, '\n')

  const trimmed = text.trim()
  const fenceMatch = trimmed.match(
    /^```(?:latex|tex|bibtex|bib)?[ \t]*\n([\s\S]*?)\n```$/,
  )
  if (fenceMatch) {
    text = fenceMatch[1]
    notes.push('Stripped markdown code fence')
  }

  // Remove BOM, zero-width space/direction marks (KEEP \u200C ZWNJ & \u200D ZWJ for Bangla!)
  const cleanedInvisible = text
    .replace(/[\uFEFF\u200B\u200E\u200F\u2060]/g, '')
    .replace(/[\u00A0\u2002-\u200A\u202F\u205F]/g, ' ')
  if (cleanedInvisible !== text) {
    text = cleanedInvisible
    notes.push('Cleaned invisible spaces')
  }

  return { text, notes }
}

function stripHarfBuzzOption(optStr) {
  return optStr
    .split(',')
    .map((p) => p.trim())
    .filter((p) => p && !/^Renderer\s*=\s*HarfBuzz$/i.test(p))
    .join(', ')
}

function isCommentedAt(src, offset) {
  const lineStart = src.lastIndexOf('\n', offset - 1) + 1
  const before = src.slice(lineStart, offset)
  return /(^|[^\\])%/.test(before)
}

/**
 * Check whether replacing [offset, offset + len) with a `% comment` would swallow
 * non-whitespace code (like a closing `}`) later on the same line or inside braces.
 */
function safeDisableReplacement(src, offset, len, commentText) {
  const lineStart = src.lastIndexOf('\n', offset - 1) + 1
  const lineEndIdx = src.indexOf('\n', offset + len)
  const lineEnd = lineEndIdx === -1 ? src.length : lineEndIdx
  const before = src.slice(lineStart, offset).trim()
  const after = src.slice(offset + len, lineEnd).trim()
  if (!before && (!after || after.startsWith('%'))) {
    return `% [OpenTeX] ${commentText}`
  }
  // Inline inside braces (e.g. inside \IfFontExistsTF{...}{...}{...}) -> never emit %
  return '\\relax'
}

/**
 * Read a balanced `{...}` group starting at `idx` (skipping leading whitespace).
 * Returns `{ content, start, end }` or `null`.
 */
function readBraceGroup(src, idx) {
  let i = idx
  while (i < src.length && /\s/.test(src[i])) i++
  if (src[i] !== '{') return null
  const start = i
  let depth = 0
  for (; i < src.length; i++) {
    const ch = src[i]
    if (ch === '\\') {
      i++
      continue
    }
    if (ch === '{') depth++
    else if (ch === '}') {
      depth--
      if (depth === 0) {
        return { content: src.slice(start + 1, i), start, end: i + 1 }
      }
    }
  }
  return null
}

/**
 * Cleanly replace top-level `\IfFontExistsTF{font}{true}{false}` (including nested chains
 * for Kalpurush / SolaimanLipi / Noto Serif Bengali / \babelfont) so missing system fonts
 * or LuaTeX `\babelfont` calls inside them never break XeLaTeX.
 */
function adaptIfFontExistsBlocks(preamble, hasBangla, notes) {
  let out = ''
  let pos = 0
  let touchedBangla = false
  const cmdRe = /\\IfFontExists(TF|T|F)\b/g

  while (pos < preamble.length) {
    cmdRe.lastIndex = pos
    const m = cmdRe.exec(preamble)
    if (!m) {
      out += preamble.slice(pos)
      break
    }
    const idx = m.index
    if (isCommentedAt(preamble, idx)) {
      out += preamble.slice(pos, idx + m[0].length)
      pos = idx + m[0].length
      continue
    }

    const kind = m[1]
    const argCount = kind === 'TF' ? 3 : 2
    const args = []
    let cursor = idx + m[0].length
    let ok = true
    for (let a = 0; a < argCount; a++) {
      const g = readBraceGroup(preamble, cursor)
      if (!g) {
        ok = false
        break
      }
      args.push(g)
      cursor = g.end
    }
    if (!ok) {
      out += preamble.slice(pos, idx + m[0].length)
      pos = idx + m[0].length
      continue
    }

    const fullBlock = preamble.slice(idx, cursor)
    const fontName = args[0].content.trim().toLowerCase()
    const referencesBangla =
      BANGLA_FONT_NAMES.has(fontName) ||
      /\\babelfont|\\bengalifont|bengali|kalpurush|solaiman|noto\s+serif\s+bengali|siyam\s+rupali|lohit|hind\s+siliguri|nikosh|vrinda/i.test(
        fullBlock,
      )
    const referencesUnavailable =
      UNAVAILABLE_LATIN_FONTS.has(fontName) || referencesBangla

    if (referencesBangla || (hasBangla && referencesUnavailable)) {
      touchedBangla = true
      notes.push('Adapted \\IfFontExistsTF font block to NotoSerifBengali.ttf')
      out += preamble.slice(pos, idx)
      out += safeDisableReplacement(
        preamble,
        idx,
        cursor - idx,
        'Adapted \\IfFontExistsTF font fallback for XeLaTeX',
      )
      pos = cursor
    } else {
      out += preamble.slice(pos, cursor)
      pos = cursor
    }
  }

  return { preamble: out, touchedBangla }
}

/**
 * Make a LaTeX source document compatible with OpenTeX's local XeLaTeX WASM engine.
 * Safe to run both on paste AND as a compile-time safety net (idempotent!).
 */
export function fixLatexForXelatex(source, projectFiles = {}) {
  const text = String(source || '')
  const notes = []

  const docBeginMatch = text.match(/^[ \t]*\\begin\{document\}/m)
  const isFullDoc = Boolean(docBeginMatch)
  const looksLikePreamble =
    isFullDoc ||
    /\\(?:documentclass|usepackage|babelprovide|babelfont|IfFontExistsTF|setmainfont|newfontfamily|setdefaultlanguage|pgfplotsset)\b/.test(
      text,
    )

  if (!looksLikePreamble) {
    return { text, notes, changed: false }
  }

  const splitIdx = docBeginMatch ? docBeginMatch.index : text.length
  let preamble = text.slice(0, splitIdx)
  const body = text.slice(splitIdx)

  const hasBangla =
    BANGLA_RE.test(text) ||
    /\b(?:bengali|bangla|latexbangla|NotoSerifBengali|Kalpurush|SolaimanLipi)\b/i.test(
      preamble,
    )

  const projectFontFiles = new Set(
    Object.keys(projectFiles)
      .filter((k) => /\.(ttf|otf)$/i.test(k))
      .map((k) => k.toLowerCase()),
  )
  projectFontFiles.add('notoserifbengali.ttf')

  let needsBanglaFontspec = false
  let replacedBabelOrPoly = false

  const replaceUncommented = (src, regex, replacer) =>
    src.replace(regex, (match, ...args) => {
      const offset = args[args.length - 2]
      if (isCommentedAt(src, offset)) return match
      return replacer(match, offset, ...args)
    })

  // 0. Handle balanced \IfFontExistsTF{Kalpurush}{...}{...} blocks BEFORE line-level replacements
  const ifFontRes = adaptIfFontExistsBlocks(preamble, hasBangla, notes)
  preamble = ifFontRes.preamble
  if (ifFontRes.touchedBangla) {
    needsBanglaFontspec = true
  }

  // 1. Fix \usepackage[...]{babel} (handles multi-line options inside [...] without crossing ])
  preamble = replaceUncommented(
    preamble,
    /\\usepackage\s*\[([^\]]*)\]\s*\{babel\}/g,
    (match, offset, opts) => {
      const hasLuaBidi =
        /\bbidi\s*=\s*(?:basic(?:-r)?|bidi-[lr])\b/i.test(opts) ||
        /\bprovide\s*=\s*\*/i.test(opts)
      const mentionsBengali = /\bbengali\b/i.test(opts)

      if (!hasLuaBidi && !(mentionsBengali && hasBangla)) return match

      if (hasBangla || mentionsBengali) {
        needsBanglaFontspec = true
        replacedBabelOrPoly = true
        notes.push('Replaced LuaLaTeX babel with XeLaTeX Bangla fontspec')
        return safeDisableReplacement(
          preamble,
          offset,
          match.length,
          'Adapted LuaLaTeX babel preamble for XeLaTeX',
        )
      }

      const cleanedOpts = opts
        .split(',')
        .map((s) => s.trim())
        .filter(
          (s) => s && !/^bidi\s*=/i.test(s) && !/^provide\s*=/i.test(s),
        )
        .join(', ')
      notes.push('Removed LuaLaTeX-only babel bidi option')
      return cleanedOpts
        ? `\\usepackage[${cleanedOpts}]{babel}`
        : '\\usepackage{babel}'
    },
  )

  // 2. Fix LuaTeX \babelprovide[...]{...}
  preamble = replaceUncommented(
    preamble,
    /\\babelprovide(?:\s*\[[^\]]*\])?\s*\{([^}]*)\}/g,
    (match, offset, lang) => {
      if (/bengali/i.test(lang) || hasBangla) {
        needsBanglaFontspec = true
        replacedBabelOrPoly = true
      }
      notes.push('Removed LuaLaTeX \\babelprovide')
      return safeDisableReplacement(
        preamble,
        offset,
        match.length,
        'Removed LuaLaTeX \\babelprovide',
      )
    },
  )

  // 3. Fix \babelfont[...]{...}[...]{...}
  preamble = replaceUncommented(
    preamble,
    /\\babelfont(?:\s*\[[^\]]*\])?\s*\{[^}]*\}(?:\s*\[[^\]]*\])?\s*\{([^}]*)\}/g,
    (match, offset, fontName) => {
      if (hasBangla || BANGLA_FONT_NAMES.has(fontName.trim().toLowerCase())) {
        needsBanglaFontspec = true
      }
      notes.push('Adapted \\babelfont for XeLaTeX')
      return safeDisableReplacement(
        preamble,
        offset,
        match.length,
        'Adapted \\babelfont for XeLaTeX',
      )
    },
  )

  // 5. Fix \usepackage{latexbangla}
  preamble = replaceUncommented(
    preamble,
    /\\usepackage(?:\s*\[[^\]]*\])?\s*\{latexbangla\}/g,
    (match, offset) => {
      needsBanglaFontspec = true
      notes.push('Adapted latexbangla to bundled NotoSerifBengali.ttf')
      return safeDisableReplacement(
        preamble,
        offset,
        match.length,
        'Adapted latexbangla for XeLaTeX',
      )
    },
  )

  // 6. Remove LuaTeX-only packages (luatextra, luacode, luaotfload)
  preamble = replaceUncommented(
    preamble,
    /\\usepackage(?:\s*\[[^\]]*\])?\s*\{(?:luatextra|luacode|luaotfload)\}/g,
    (match, offset) => {
      notes.push('Commented out LuaTeX-only package')
      return safeDisableReplacement(
        preamble,
        offset,
        match.length,
        `LuaTeX-only: ${match}`,
      )
    },
  )

  // 7. Comment out pdfLaTeX inputenc, listingsutf8, & conflicting T1 fontenc
  preamble = replaceUncommented(
    preamble,
    /\\usepackage\s*\[[^\]]*utf8[^\]]*\]\s*\{inputenc\}/gi,
    (match, offset) => {
      notes.push('Removed redundant pdfLaTeX inputenc')
      return safeDisableReplacement(
        preamble,
        offset,
        match.length,
        'XeLaTeX is natively UTF-8 (inputenc not needed)',
      )
    },
  )

  preamble = replaceUncommented(
    preamble,
    /\\usepackage(?:\s*\[[^\]]*\])?\s*\{listingsutf8\}/g,
    (match, offset) => {
      notes.push('Replaced pdfLaTeX-only listingsutf8 with listings')
      const hasListings = /\\usepackage(?:\s*\[[^\]]*\])?\s*\{listings\}/.test(
        preamble,
      )
      return hasListings
        ? safeDisableReplacement(
            preamble,
            offset,
            match.length,
            'Removed pdfLaTeX-only listingsutf8 (listings already loaded)',
          )
        : '\\usepackage{listings}'
    },
  )

  // 7b. Clamp pgfplots compat > 1.16 (SwiftLaTeX bundles pgfplots 1.16)
  if (/\\pgfplotsset\b/.test(preamble)) {
    preamble = replaceUncommented(
      preamble,
      /(\bcompat\s*=\s*)(1\.(?:1[7-9]|[2-9]\d)|[2-9]\.\d+)\b/g,
      (match, offset, prefix, ver) => {
        notes.push(`Adjusted pgfplots compat=${ver} to compat=1.16`)
        return `${prefix}1.16`
      },
    )
  }

  if (
    hasBangla ||
    /\\usepackage(?:\s*\[[^\]]*\])?\s*\{fontspec\}/.test(preamble) ||
    needsBanglaFontspec
  ) {
    preamble = replaceUncommented(
      preamble,
      /\\usepackage\s*\[\s*T1\s*\]\s*\{fontenc\}/gi,
      (match, offset) => {
        notes.push('Removed conflicting T1 fontenc for Unicode XeLaTeX')
        return safeDisableReplacement(
          preamble,
          offset,
          match.length,
          'Removed T1 fontenc (conflicts with XeLaTeX Unicode fonts)',
        )
      },
    )
  }

  // 8. Rewrite unavailable system fonts & strip Renderer=HarfBuzz in \setmainfont / \setsansfont / \newfontfamily
  preamble = replaceUncommented(
    preamble,
    /(\\(?:setmainfont|setsansfont|setmonofont|newfontfamily\s*\\[a-zA-Z@]+))(?:\s*\[([^\]]*)\])?\s*\{([^}]+)\}(?:\s*\[([^\]]*)\])?/g,
    (match, offset, cmd, optBefore, rawFont, optAfter) => {
      const fontClean = rawFont.trim()
      const fontLower = fontClean.toLowerCase()
      const mergedOpts = [optBefore, optAfter].filter(Boolean).join(', ')
      const isBanglaFamily = /\\bengalifont\b/i.test(cmd)

      if (fontLower === 'kalpurush' || fontLower === 'kalpurush.ttf') {
        return cmd + '[' + (stripHarfBuzzOption(mergedOpts) || 'Script=Bengali') + ']{kalpurush.ttf}'
      }
      if (projectFontFiles.has(fontLower) && fontLower !== 'notoserifbengali.ttf') return match
      if (BANGLA_FONT_NAMES.has(fontLower) || (isBanglaFamily && fontLower !== 'notoserifbengali.ttf')) {
        notes.push(`Mapped font "${fontClean}" to NotoSerifBengali.ttf`)
        return `${cmd}${BANGLA_FONT_SPEC}`
      }

      if (fontLower === 'notoserifbengali.ttf') {
        const cleanedOpt = stripHarfBuzzOption(mergedOpts)
        if (!/AutoFakeBold/i.test(cleanedOpt)) {
          const base = cleanedOpt || 'Script=Bengali'
          const sep = base ? ', ' : ''
          return `${cmd}[${base}${sep}AutoFakeBold=2.5, AutoFakeSlant=0.2]{NotoSerifBengali.ttf}`
        }
        if (cleanedOpt !== mergedOpts) {
          notes.push('Removed LuaTeX-only Renderer=HarfBuzz option')
          return cleanedOpt
            ? `${cmd}[${cleanedOpt}]{NotoSerifBengali.ttf}`
            : `${cmd}{NotoSerifBengali.ttf}`
        }
        return match
      }

      if (
        !projectFontFiles.has(fontLower) &&
        UNAVAILABLE_LATIN_FONTS.has(fontLower)
      ) {
        if (hasBangla && !/setmonofont/i.test(cmd)) {
          notes.push(`Mapped "${fontClean}" to NotoSerifBengali.ttf`)
          return `${cmd}${BANGLA_FONT_SPEC}`
        }
        notes.push(`Fell back from unavailable system font "${fontClean}"`)
        return safeDisableReplacement(
          preamble,
          offset,
          match.length,
          `System font "${fontClean}" unavailable in WASM; using default TeX font`,
        )
      }

      if (/Renderer\s*=\s*HarfBuzz/i.test(mergedOpts)) {
        const cleaned = stripHarfBuzzOption(mergedOpts)
        notes.push('Removed LuaTeX-only Renderer=HarfBuzz option')
        return cleaned
          ? `${cmd}[${cleaned}]{${fontClean}}`
          : `${cmd}{${fontClean}}`
      }

      return match
    },
  )

  // 9. Ensure \usepackage{fontspec} is loaded EARLY (right after \documentclass) if needed
  const hasFontspecPkg =
    /(^|\n)[ \t]*\\usepackage(?:\s*\[[^\]]*\])?\s*\{fontspec\}/.test(preamble)
  const usesFontspecMacro =
    /\\(?:IfFontExistsTF|IfFontExistsT|IfFontExistsF|setmainfont|setsansfont|setmonofont|newfontfamily|defaultfontfeatures)\b/.test(
      preamble,
    )
  const alreadyHasNoto = /(?:NotoSerifBengali|kalpurush)\.ttf/i.test(preamble) || (usesFontspecMacro && [...projectFontFiles].some(path => preamble.toLowerCase().includes('{'+path+'}')))

  const docClassRe =
    /(^|\n)([ \t]*\\documentclass(?:\s*\[[^\]]*\])?\s*\{[^}]+\}[ \t]*)/
  const injectAfterDocClass = (blockStr) => {
    if (docClassRe.test(preamble)) {
      preamble = preamble.replace(docClassRe, `$1$2\n${blockStr}`)
      return true
    }
    return false
  }

  if ((needsBanglaFontspec || hasBangla) && !alreadyHasNoto) {
    const injectLines = []
    if (!hasFontspecPkg) injectLines.push('\\usepackage{fontspec}')
    injectLines.push(`\\setmainfont${BANGLA_FONT_SPEC}`)
    injectLines.push(`\\setsansfont${BANGLA_FONT_SPEC}`)
    injectLines.push(`\\newfontfamily\\bengalifont${BANGLA_FONT_SPEC}`)

    if (
      replacedBabelOrPoly ||
      /\\(?:textbengali|foreignlanguage|selectlanguage)\b|\\begin\{bengali\}/.test(
        body,
      )
    ) {
      injectLines.push('\\providecommand{\\textbengali}[1]{{\\bengalifont #1}}')
      injectLines.push('\\providecommand{\\foreignlanguage}[2]{#2}')
      injectLines.push('\\providecommand{\\selectlanguage}[1]{}')
      if (
        /\\begin\{bengali\}/.test(body) &&
        !/\\newenvironment\{bengali\}/.test(preamble)
      ) {
        injectLines.push('\\newenvironment{bengali}{\\bengalifont}{}')
      }
    }

    const block = `% [OpenTeX] XeLaTeX Bangla & Latin Unicode font setup\n${injectLines.join('\n')}`
    if (!injectAfterDocClass(block)) {
      preamble = block + '\n' + preamble
    }
    if (
      !notes.some(
        (n) => n.includes('Bangla') || n.includes('NotoSerifBengali'),
      )
    ) {
      notes.push('Configured XeLaTeX Bangla font (NotoSerifBengali.ttf)')
    }
  } else {
    // Ensure fontspec is loaded early if any fontspec command (like \IfFontExistsTF) appears in preamble
    if (usesFontspecMacro && !hasFontspecPkg) {
      injectAfterDocClass('\\usepackage{fontspec}')
      notes.push('Added \\usepackage{fontspec} for XeLaTeX font commands')
    }
    if (replacedBabelOrPoly) {
      const shims = []
      if (
        /\\textbengali\b/.test(body) &&
        !/\\(?:provide|new)command\{\\textbengali\}/.test(preamble)
      ) {
        if (!/\\bengalifont\b/.test(preamble)) {
          shims.push(`\\newfontfamily\\bengalifont${BANGLA_FONT_SPEC}`)
        }
        shims.push('\\providecommand{\\textbengali}[1]{{\\bengalifont #1}}')
      }
      if (
        /\\foreignlanguage\b/.test(body) &&
        !/\\(?:provide|new)command\{\\foreignlanguage\}/.test(preamble)
      ) {
        shims.push('\\providecommand{\\foreignlanguage}[2]{#2}')
      }
      if (
        /\\selectlanguage\b/.test(body) &&
        !/\\(?:provide|new)command\{\\selectlanguage\}/.test(preamble)
      ) {
        shims.push('\\providecommand{\\selectlanguage}[1]{}')
      }
      if (shims.length && isFullDoc) {
        preamble = preamble.replace(/\s*$/, '') + '\n' + shims.join('\n') + '\n\n'
      }
    }
  }

  const uniqueNotes = [...new Set(notes)]
  const result = preamble + body
  return {
    text: result,
    notes: uniqueNotes,
    changed: result !== text,
  }
}

/**
 * Cleanly auto-format LaTeX indentation, blank lines, and trailing spaces
 * while leaving verbatim/code environments untouched.
 */
export function formatLatex(source, options = {}) {
  const { indentUnit = '  ', baseIndent = '' } = options
  const lines = String(source || '')
    .replace(/\r\n?/g, '\n')
    .split('\n')

  const out = []
  let depth = 0
  let verbatimEnv = null
  let blankRun = 0

  for (let i = 0; i < lines.length; i++) {
    const rawLine = lines[i]

    if (verbatimEnv) {
      out.push(rawLine.replace(/[ \t]+$/, ''))
      const endVerb = rawLine.match(/\\end\{([^}]+)\}/)
      if (endVerb && endVerb[1] === verbatimEnv) {
        verbatimEnv = null
      }
      blankRun = 0
      continue
    }

    const stripped = rawLine.replace(/\t/g, indentUnit).trim()

    if (!stripped) {
      blankRun++
      if (blankRun <= 1 && out.length > 0) out.push('')
      continue
    }
    blankRun = 0

    const codePart = stripped.replace(/(^|[^\\])%.*/, '$1')
    const begins = [...codePart.matchAll(/\\begin\{([^}]+)\}/g)].map((m) => m[1])
    const ends = [...codePart.matchAll(/\\end\{([^}]+)\}/g)].map((m) => m[1])

    const startsWithEnd = /^\\end\{([^}]+)\}/.exec(stripped)
    const isDocBoundary =
      (begins.length === 1 && begins[0] === 'document' && ends.length === 0) ||
      (ends.length === 1 && ends[0] === 'document' && begins.length === 0)

    if (isDocBoundary) {
      depth = 0
      out.push(baseIndent + stripped)
      continue
    }

    let leadingEnds = 0
    if (startsWithEnd && startsWithEnd[1] !== 'document') {
      leadingEnds = 1
      depth = Math.max(0, depth - 1)
    }

    const indent = baseIndent + indentUnit.repeat(depth)
    out.push(indent + stripped)

    let delta = 0
    for (const env of begins) {
      if (env === 'document') continue
      if (VERBATIM_ENVS.has(env) && !ends.includes(env)) {
        verbatimEnv = env
      } else {
        delta++
      }
    }
    let skippedFirstEnd = leadingEnds
    for (const env of ends) {
      if (env === 'document') continue
      if (skippedFirstEnd > 0) {
        skippedFirstEnd--
        continue
      }
      delta--
    }
    depth = Math.max(0, depth + delta)
  }

  while (out.length > 0 && out[out.length - 1] === '') out.pop()
  return out.join('\n')
}

export function autoFixAndFormatLatex(raw, options = {}) {
  const { projectFiles = {}, baseIndent = '', forceFormat = false } = options

  const { text: cleaned, notes: cleanNotes } = cleanRawPaste(raw)
  const { text: fixed, notes: fixNotes } = fixLatexForXelatex(
    cleaned,
    projectFiles,
  )

  const isMultiLine = fixed.includes('\n')
  const shouldFormat = forceFormat || isMultiLine
  const formatted = shouldFormat ? formatLatex(fixed, { baseIndent }) : fixed

  const allNotes = [...cleanNotes, ...fixNotes]
  if (shouldFormat && formatted !== fixed) {
    allNotes.push('Formatted indentation')
  }

  return {
    text: formatted,
    notes: [...new Set(allNotes)],
    changed: formatted !== raw,
  }
}
