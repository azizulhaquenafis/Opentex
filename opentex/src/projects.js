import { get, set } from 'idb-keyval'

const LEGACY_KEY = 'opentex-projects-v1'
let currentAccountId = 'guest'
let data

function storageKey(accountId) {
  return `${LEGACY_KEY}:${accountId || 'guest'}`
}

function defaultMainFile(files) {
  if (Object.hasOwn(files, 'main.tex')) return 'main.tex'
  const rootTex = Object.keys(files).find(
    (p) => !p.includes('/') && p.endsWith('.tex'),
  )
  if (rootTex) return rootTex
  const anyTex = Object.keys(files).find((p) => p.endsWith('.tex'))
  return anyTex || Object.keys(files)[0] || 'main.tex'
}

export function normalizeProject(p) {
  if (!Array.isArray(p.folders)) p.folders = []
  if (!Array.isArray(p.tabs)) p.tabs = []
  if (!Array.isArray(p.tags)) p.tags = []
  p.archived = Boolean(p.archived)
  p.trashed = Boolean(p.trashed)
  p.trashedAt = p.trashedAt || null
  p.owner = p.owner || 'You'
  if (!p.mainFile || !Object.hasOwn(p.files, p.mainFile)) {
    p.mainFile = defaultMainFile(p.files)
  }
  if (!p.active || !Object.hasOwn(p.files, p.active)) {
    p.active = p.mainFile
  }
  if (!p.updatedAt) p.updatedAt = Date.now()
  return p
}

async function fetchSampleFiles() {
  const files = {}
  const paths = [
    'main.tex',
    'preamble.tex',
    'references.bib',
    'figures/wave.pdf',
    'preview.pdf',
  ]
  const entries = await Promise.all(
    paths.map(async (path) => {
      const r = await fetch('/sample/' + path)
      if (!r.ok) throw new Error('Cannot load ' + path)
      return [
        path,
        path.endsWith('.pdf')
          ? new Uint8Array(await r.arrayBuffer())
          : await r.text(),
      ]
    }),
  )
  Object.assign(files, Object.fromEntries(entries))
  const pdf = files['preview.pdf']
  delete files['preview.pdf']
  return { files, pdf }
}

function defaultWorkspace(sample) {
  return {
    active: sample ? sample.id : null,
    projects: sample ? [sample] : [],
    tags: [],
    deletedIds: {},
    fontSize: 13,
    numbers: true,
    wordWrap: true,
    autoCloseBrackets: true,
    autoCompile: false,
    theme: 'light',
    sidebarWidth: 236,
    editorRatio: 0.5,
  }
}

function normalizeWorkspace(ws) {
  ws.fontSize ??= 13
  ws.numbers ??= true
  ws.wordWrap ??= true
  ws.autoCloseBrackets ??= true
  ws.autoCompile ??= false
  ws.theme ??= 'light'
  ws.sidebarWidth ??= 236
  ws.editorRatio ??= 0.5
  if (!Array.isArray(ws.projects)) ws.projects = []
  if (!Array.isArray(ws.tags)) ws.tags = []
  if (!ws.deletedIds || typeof ws.deletedIds !== 'object') ws.deletedIds = {}
  ws.projects.forEach(normalizeProject)
  return ws
}

export async function loadProjects(accountId = 'guest') {
  currentAccountId = accountId || 'guest'
  let stored = await get(storageKey(currentAccountId))

  // Migrate legacy single-account IndexedDB key seamlessly on first load
  if (!stored && currentAccountId === 'guest') {
    const legacy = await get(LEGACY_KEY)
    if (legacy) {
      stored = legacy
      await set(storageKey('guest'), stored)
    }
  }

  if (!stored) {
    let sample = null
    try {
      const { files, pdf } = await fetchSampleFiles()
      sample = normalizeProject({
        id: crypto.randomUUID(),
        name: 'Signal analysis',
        files,
        folders: ['figures'],
        pdf,
        mainFile: 'main.tex',
        active: 'main.tex',
        tabs: ['main.tex', 'preamble.tex'],
        tags: [],
        archived: false,
        trashed: false,
        owner: 'You',
        dirty: false,
        updatedAt: Date.now(),
      })
    } catch {
      sample = null
    }
    data = defaultWorkspace(sample)
    await save()
  } else {
    data = normalizeWorkspace(stored)
  }
  return data
}

export async function getGuestProjectsSnapshot() {
  const guest = (await get(storageKey('guest'))) || (await get(LEGACY_KEY))
  return guest?.projects ? guest.projects.map((p) => normalizeProject({ ...p })) : []
}

export function getWorkspaceData() {
  return data
}

export function save() {
  return set(storageKey(currentAccountId), data)
}

export async function newProject(name, template = 'blank', owner = 'You') {
  let files = {}
  let folders = []
  let pdf = null
  let dirty = true

  if (template === 'sample') {
    const sample = await fetchSampleFiles()
    files = sample.files
    folders = ['figures']
    pdf = sample.pdf
    dirty = false
  } else if (template === 'bangla') {
    files = {
      'main.tex': String.raw`% বাংলা নথি · XeLaTeX
\documentclass[12pt]{article}
\usepackage{fontspec}
\setmainfont[Script=Bengali]{NotoSerifBengali.ttf}

\title{আমার প্রথম বাংলা নথি}
\author{OpenTeX}
\date{\today}

\begin{document}
\maketitle

\section{পরিচিতি}
ওপেনটেকে স্বাগতম। এখানে বাংলায় লিখুন এবং \texttt{Ctrl+S} বা \texttt{Cmd+S} চেপে সাথে সাথে কম্পাইল করুন।

\end{document}
`,
    }
  } else if (template === 'ieee') {
    files = {
      'main.tex': String.raw`\documentclass[10pt,twocolumn]{article}
\usepackage[margin=18mm]{geometry}
\usepackage{amsmath,amssymb,graphicx}

\title{\textbf{A Concise Academic Paper Template}}
\author{First Author \quad Second Author \\ \small Department of Computer Science}
\date{}

\begin{document}
\maketitle

\begin{abstract}
This template demonstrates a clean two-column layout ready for immediate compilation in OpenTeX. Edit any section and press \texttt{Ctrl+S} / \texttt{Cmd+S} to recompile.
\end{abstract}

\section{Introduction}
Structured technical writing benefits from clear mathematical notation and reproducible typography.

\section{Method}
Consider the optimization objective:
\begin{equation}
  \mathcal{L}(\theta) = \frac{1}{N} \sum_{i=1}^{N} \ell\bigl(f_\theta(x_i), y_i\bigr) + \lambda \|\theta\|_2^2.
\end{equation}

\section{Results}
Table~\ref{tab:results} summarizes the baseline comparison.

\begin{table}[h]
  \centering
  \caption{Summary of experimental results.}
  \label{tab:results}
  \begin{tabular}{lcc}
    \hline
    Method & Accuracy & Runtime (ms) \\
    \hline
    Baseline & 91.4\% & 14.2 \\
    Proposed & \textbf{95.8\%} & \textbf{9.6} \\
    \hline
  \end{tabular}
\end{table}

\section{Conclusion}
We presented a minimal two-column template compatible with local XeLaTeX compilation.

\end{document}
`,
      'references.bib': String.raw`@article{example2026,
  author  = {Ada Lovelace},
  title   = {Notes on the Analytical Engine},
  journal = {Journal of Computing},
  year    = {2026}
}
`,
    }
  } else {
    files = {
      'main.tex': String.raw`\documentclass[11pt]{article}
\usepackage[margin=25mm]{geometry}
\usepackage{amsmath}

\title{${name.replace(/[\\{}#$%&_^~]/g, '') || 'Untitled Document'}}
\author{${owner === 'You' ? 'Author Name' : owner.replace(/[\\{}#$%&_^~]/g, '')}}
\date{\today}

\begin{document}
\maketitle

\section{Introduction}
Write your document here. Press \texttt{Ctrl+S} (Windows/Linux) or \texttt{Cmd+S} (Mac) to save and compile.

\end{document}
`,
    }
  }

  const project = normalizeProject({
    id: crypto.randomUUID(),
    name,
    files,
    folders,
    pdf,
    mainFile: 'main.tex',
    active: 'main.tex',
    tabs: ['main.tex'],
    tags: [],
    archived: false,
    trashed: false,
    owner,
    dirty,
    updatedAt: Date.now(),
  })
  data.projects.push(project)
  return project
}

export function duplicateProject(source, newName) {
  const clonedFiles = {}
  for (const [path, val] of Object.entries(source.files)) {
    clonedFiles[path] = typeof val === 'string' ? val : new Uint8Array(val)
  }
  const project = normalizeProject({
    id: crypto.randomUUID(),
    name: newName || source.name + ' (Copy)',
    files: clonedFiles,
    folders: [...(source.folders || [])],
    pdf: source.pdf ? new Uint8Array(source.pdf) : null,
    log: source.log,
    mainFile: source.mainFile || 'main.tex',
    active: source.active || 'main.tex',
    tabs: [...(source.tabs || [])],
    tags: [...(source.tags || [])],
    archived: false,
    trashed: false,
    owner: source.owner || 'You',
    dirty: source.dirty,
    updatedAt: Date.now(),
  })
  data.projects.push(project)
  return project
}

export function importZipProject(name, files, folders = [], owner = 'You') {
  const mainFile = defaultMainFile(files)
  const project = normalizeProject({
    id: crypto.randomUUID(),
    name,
    files,
    folders,
    pdf: null,
    mainFile,
    active: mainFile,
    tabs: [mainFile],
    tags: [],
    archived: false,
    trashed: false,
    owner,
    dirty: true,
    updatedAt: Date.now(),
  })
  data.projects.push(project)
  return project
}

export function permanentlyDeleteProject(id) {
  const idx = data.projects.findIndex((p) => p.id === id)
  if (idx === -1) return false
  data.projects.splice(idx, 1)
  data.deletedIds = data.deletedIds || {}
  data.deletedIds[id] = Date.now()
  return true
}
