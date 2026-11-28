/**
 * Parallel HTTP/2 TeX Live package pre-fetcher for SwiftLaTeX XeTeX.
 *
 * SwiftLaTeX's built-in kpse_find_file_impl fetches missing TeX Live files via
 * synchronous serial XMLHttpRequests (1 file per round-trip = 30-90s for TikZ/tcolorbox).
 * By scanning `\usepackage`, `\usetikzlibrary`, and `\tcbuselibrary` beforehand and
 * fetching all uncached dependency files concurrently (16 parallel requests over HTTP/2),
 * even a brand-new cold browser compiles complex TikZ + tcolorbox documents 5x-8x faster.
 */

const PGFTIKZ_CORE = [
  '26/tikz.sty',
  '26/pgf.sty',
  '26/pgfrcs.sty',
  '26/pgfrcs.code.tex',
  '26/pgfcore.sty',
  '26/pgfcore.code.tex',
  '26/pgfutil-common.tex',
  '26/pgfutil-common-lists.tex',
  '26/pgfutil-latex.def',
  '26/pgfsys.sty',
  '26/pgfsys.code.tex',
  '26/pgfsys.cfg',
  '26/pgfsys-xetex.def',
  '26/pgfsys-common-pdf-via-dvi.def',
  '26/pgfsyssoftpath.code.tex',
  '26/pgfsysprotocol.code.tex',
  '26/pgfkeys.code.tex',
  '26/pgfkeysfiltered.code.tex',
  '26/pgfcorepoints.code.tex',
  '26/pgfcorepathconstruct.code.tex',
  '26/pgfcorepathusage.code.tex',
  '26/pgfcorescopes.code.tex',
  '26/pgfcoregraphicstate.code.tex',
  '26/pgfcoretransformations.code.tex',
  '26/pgfcorequick.code.tex',
  '26/pgfcoreobjects.code.tex',
  '26/pgfcorepathprocessing.code.tex',
  '26/pgfcorearrows.code.tex',
  '26/pgfcoreshade.code.tex',
  '26/pgfcoreimage.code.tex',
  '26/pgfcoreexternal.code.tex',
  '26/pgfcorelayers.code.tex',
  '26/pgfcoretransparency.code.tex',
  '26/pgfcorepatterns.code.tex',
  '26/pgfcorerdf.code.tex',
  '26/pgfmath.code.tex',
  '26/pgfmathcalc.code.tex',
  '26/pgfmathutil.code.tex',
  '26/pgfmathparser.code.tex',
  '26/pgfmathfunctions.code.tex',
  '26/pgfmathfunctions.basic.code.tex',
  '26/pgfmathfunctions.trigonometric.code.tex',
  '26/pgfmathfunctions.random.code.tex',
  '26/pgfmathfunctions.comparison.code.tex',
  '26/pgfmathfunctions.base.code.tex',
  '26/pgfmathfunctions.round.code.tex',
  '26/pgfmathfunctions.misc.code.tex',
  '26/pgfmathfunctions.integerarithmetics.code.tex',
  '26/pgfmathfloat.code.tex',
  '26/pgfcomp-version-0-65.sty',
  '26/pgfcomp-version-1-18.sty',
  '26/pgffor.sty',
  '26/pgffor.code.tex',
  '26/pgfmodulematrix.code.tex',
  '26/tikz.code.tex',
  '26/pgflibraryplothandlers.code.tex',
  '26/tikzlibrarytopaths.code.tex',
  '26/everyshi.sty',
  '26/everyshi-ltx.sty',
  '26/pgf.cfg',
]

const PACKAGE_DEPS = {
  tikz: PGFTIKZ_CORE,
  pgf: PGFTIKZ_CORE,
  pgfplots: [...PGFTIKZ_CORE, '26/pgfplots.sty', '26/pgfplots.code.tex'],
  tcolorbox: [
    ...PGFTIKZ_CORE,
    '26/tcolorbox.sty',
    '26/verbatim.sty',
    '26/environ.sty',
    '26/trimspaces.sty',
    '26/etoolbox.sty',
    '26/pdfcol.sty',
  ],
  adjustbox: [
    '26/adjustbox.sty',
    '26/xkeyval.sty',
    '26/xkeyval.tex',
    '26/xkvutils.tex',
    '26/adjcalc.sty',
    '26/trimclip.sty',
    '26/collectbox.sty',
    '26/tc-xetex.def',
    '26/ifoddpage.sty',
    '26/varwidth.sty',
  ],
  enumitem: ['26/enumitem.sty'],
  tabularx: ['26/tabularx.sty', '26/array.sty'],
  longtable: ['26/longtable.sty'],
  fancyhdr: ['26/fancyhdr.sty'],
  needspace: ['26/needspace.sty'],
  colortbl: ['26/colortbl.sty', '26/array.sty'],
  booktabs: ['26/booktabs.sty'],
  multirow: ['26/multirow.sty'],
  array: ['26/array.sty'],
  calc: ['26/calc.sty'],
  float: ['26/float.sty'],
  caption: ['26/caption.sty', '26/caption3.sty'],
  subcaption: ['26/subcaption.sty', '26/caption.sty', '26/caption3.sty'],
  setspace: ['26/setspace.sty'],
  ulem: ['26/ulem.sty'],
  cancel: ['26/cancel.sty'],
  mathtools: ['26/mathtools.sty', '26/mhsetup.sty'],
  physics: ['26/physics.sty', '26/xparse.sty'],
  listings: ['26/listings.sty', '26/lstmisc.sty', '26/listings.cfg'],
  amssymb: [
    '26/amssymb.sty',
    '26/amsfonts.sty',
    '26/umsa.fd',
    '26/umsb.fd',
    '3/msam10',
    '3/msam7',
    '3/msam5',
    '3/msbm10',
    '3/msbm7',
    '3/msbm5',
    '20/msam10.ofm',
    '20/msam7.ofm',
    '20/msam5.ofm',
    '20/msbm10.ofm',
    '20/msbm7.ofm',
    '20/msbm5.ofm',
    '32/msam10.pfb',
    '32/msam7.pfb',
    '32/msam5.pfb',
    '32/msbm10.pfb',
    '32/msbm7.pfb',
    '32/msbm5.pfb',
  ],
  amsfonts: [
    '26/amsfonts.sty',
    '26/umsa.fd',
    '26/umsb.fd',
    '3/msam10',
    '3/msam7',
    '3/msam5',
    '3/msbm10',
    '3/msbm7',
    '3/msbm5',
    '20/msam10.ofm',
    '20/msam7.ofm',
    '20/msam5.ofm',
    '20/msbm10.ofm',
    '20/msbm7.ofm',
    '20/msbm5.ofm',
    '32/msam10.pfb',
    '32/msam7.pfb',
    '32/msam5.pfb',
    '32/msbm10.pfb',
    '32/msbm7.pfb',
    '32/msbm5.pfb',
  ],
  hyperref: [
    '26/hyperref.sty',
    '26/pd1enc.def',
    '26/puenc.def',
    '26/hxetex.def',
    '26/nameref.sty',
    '26/url.sty',
    '26/kvoptions.sty',
    '26/kvsetkeys.sty',
    '26/infwarerr.sty',
    '26/ltxcmds.sty',
    '26/intcalc.sty',
    '26/bigintcalc.sty',
    '26/bitset.sty',
    '26/atbegshi.sty',
    '26/atveryend.sty',
    '26/rerunfilecheck.sty',
    '26/uniquecounter.sty',
    '26/stringenc.sty',
    '26/letltxmacro.sty',
    '26/hycolor.sty',
    '26/auxhook.sty',
    '26/refcount.sty',
    '26/gettitlestring.sty',
  ],
}

const TCB_LIB_DEPS = {
  skins: ['26/tcbskins.code.tex', '26/tcbskinsjigsaw.code.tex'],
  breakable: ['26/tcbbreakable.code.tex', '26/pdfcol.sty'],
  theorems: ['26/tcbtheorems.code.tex'],
  listings: ['26/tcblistings.code.tex', '26/listings.sty'],
  hooks: ['26/tcbhooks.code.tex'],
  xparse: ['26/tcbxparse.code.tex'],
  vignette: ['26/tcbvignette.code.tex'],
}

export function collectCandidateKeys(sources) {
  const keys = new Set()

  for (const [path, val] of Object.entries(sources)) {
    if (typeof val !== 'string' || !/\.(tex|sty|cls)$/i.test(path)) continue
    // Strip commented lines
    const code = val.replace(/(^|[^\\])%.*/gm, '$1')

    // \usepackage[opts]{pkg1, pkg2}
    for (const m of code.matchAll(
      /\\usepackage(?:\s*\[([^\]]*)\])?\s*\{([^}]+)\}/g,
    )) {
      const opts = (m[1] || '').toLowerCase()
      const pkgs = m[2]
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean)

      for (const pkg of pkgs) {
        if (pkg === 'xcolor' && /\btable\b/.test(opts)) {
          for (const k of PACKAGE_DEPS.colortbl) keys.add(k)
        }
        if (PACKAGE_DEPS[pkg]) {
          for (const k of PACKAGE_DEPS[pkg]) keys.add(k)
        } else if (!/^(?:amsmath|fontspec|graphicx|geometry|xcolor)$/.test(pkg)) {
          keys.add(`26/${pkg}.sty`)
        }
      }
    }

    // \usetikzlibrary{lib1, lib2}
    for (const m of code.matchAll(/\\usetikzlibrary\s*\{([^}]+)\}/g)) {
      for (const lib of m[1].split(',').map((s) => s.trim()).filter(Boolean)) {
        keys.add(`26/tikzlibrary${lib}.code.tex`)
        keys.add(`26/pgflibrary${lib}.code.tex`)
      }
    }

    // \tcbuselibrary{lib1, lib2}
    for (const m of code.matchAll(/\\tcbuselibrary\s*\{([^}]+)\}/g)) {
      for (const lib of m[1].split(',').map((s) => s.trim()).filter(Boolean)) {
        if (TCB_LIB_DEPS[lib]) {
          for (const k of TCB_LIB_DEPS[lib]) keys.add(k)
        } else {
          keys.add(`26/tcb${lib}.code.tex`)
        }
      }
    }
  }

  return [...keys]
}

/**
 * Fetch uncached TeX Live files in parallel (HTTP/2 multiplexed, concurrency 16).
 */
export async function prefetchMissingPackages(
  sources,
  endpoint,
  knownLookups,
  report,
) {
  const candidates = collectCandidateKeys(sources).filter(
    (k) => !Object.hasOwn(knownLookups, k),
  )
  if (!candidates.length) return null

  const files = {}
  const lookups = {}
  let done = 0
  let fetchedFiles = 0
  const total = candidates.length
  const CONCURRENCY = 16
  let cursor = 0

  report?.(`Prefetching ${total} TeX packages in parallel…`)

  async function worker() {
    while (cursor < total) {
      const idx = cursor++
      const key = candidates[idx]
      try {
        const res = await fetch(endpoint + 'xetex/' + key, {
          redirect: 'manual',
        })
        if (res.status === 200) {
          const fileid = res.headers.get('fileid')
          if (fileid) {
            const bytes = new Uint8Array(await res.arrayBuffer())
            files[fileid] = bytes
            lookups[key] = fileid
            fetchedFiles++
          }
        } else if (
          res.status === 301 ||
          res.status === 404 ||
          res.type === 'opaqueredirect'
        ) {
          lookups[key] = null
        }
      } catch {
        /* fallback to worker kpse if network hiccups */
      }
      done++
      if (done % 12 === 0 || done === total) {
        report?.(`Prefetching TeX packages (${done}/${total})…`)
      }
    }
  }

  await Promise.all(
    Array.from({ length: Math.min(CONCURRENCY, total) }, () => worker()),
  )

  const count = Object.keys(lookups).length
  return count > 0 ? { files, lookups, count, fetchedFiles } : null
}
