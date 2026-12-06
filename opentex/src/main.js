import { buildKey } from './build-key.js'
import './offline.js'
import './style.css'
import { fillIcons, icon, googleIcon } from './icons.js'
import { makeEditor } from './editor.js'
import { pdfAction, showPdf, renderAssetPdf } from './preview.js'
import { compile, parseLatexLog, warmCompiler } from './compiler.js'
import {
  loadProjects,
  getGuestProjectsSnapshot,
  newProject,
  duplicateProject,
  importZipProject,
  permanentlyDeleteProject,
  save,
} from './projects.js'
import {
  getGoogleClientId,
  setRuntimeGoogleClientId,
  isClientIdFromEnv,
  getCurrentUser,
  hasActiveToken,
  restoreSavedUser,
  signInWithGoogle,
  ensureFreshToken,
  signOutGoogle,
  pullFromGoogleDrive,
  pushToGoogleDrive,
  mergeWorkspaces,
} from './cloud.js'

const $ = (id) => document.getElementById(id)
const esc = (s) =>
  String(s).replace(
    /[&<>"']/g,
    (c) =>
      ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[
        c
      ],
  )

const isMac = /Mac|iPhone|iPad/i.test(navigator.platform)
const shortcutCompile = isMac ? '⌘S' : 'Ctrl+S'
const shortcutAlt = isMac ? '⌘↵' : 'Ctrl+↵'

const TEXT_EXT_RE =
  /\.(tex|bib|sty|cls|txt|csv|md|bst|def|cfg|clo|dtx|ins|ltx|tikz|pgf|svg|json|yaml|yml|log|aux|toc)$/i
const IMAGE_EXT_RE = /\.(png|jpe?g|gif|webp|svg|bmp)$/i

function isTextFilename(name) {
  return TEXT_EXT_RE.test(name)
}

function fileIcon(path) {
  if (path.endsWith('.tex') || path.endsWith('.sty') || path.endsWith('.cls'))
    return 'tex'
  if (path.endsWith('.bib')) return 'bib'
  if (/\.(pdf|png|jpe?g|gif|webp|svg|eps)$/i.test(path)) return 'image'
  return 'file'
}

function formatBytes(bytes) {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`
}

function parentDir(path) {
  const idx = path.lastIndexOf('/')
  return idx === -1 ? '' : path.slice(0, idx)
}

function baseName(path) {
  const idx = path.lastIndexOf('/')
  return idx === -1 ? path : path.slice(idx + 1)
}

function safePath(s) {
  if (!s || s.length > 200) return false
  if (s.startsWith('/') || s.endsWith('/')) return false
  return s
    .split('/')
    .every(
      (part) =>
        part &&
        part !== '.' &&
        part !== '..' &&
        !/[\\:\x00-\x1f*?"<>|]/.test(part) &&
        !['__proto__', 'prototype', 'constructor'].includes(part),
    )
}

function safeSegment(name) {
  return (
    !!name &&
    name.length <= 120 &&
    !name.includes('/') &&
    name !== '.' &&
    name !== '..' &&
    !/[\\:\x00-\x1f*?"<>|]/.test(name) &&
    !['__proto__', 'prototype', 'constructor'].includes(name)
  )
}

function formatRelativeOverleaf(ts, owner = 'You') {
  if (!ts) return `Just now by ${owner}`
  const sec = Math.max(0, Math.floor((Date.now() - ts) / 1000))
  let rel
  if (sec < 45) rel = 'Just now'
  else if (sec < 90) rel = 'a minute ago'
  else if (sec < 3600) rel = `${Math.floor(sec / 60)} minutes ago`
  else if (sec < 7200) rel = 'an hour ago'
  else if (sec < 86400) rel = `${Math.floor(sec / 3600)} hours ago`
  else if (sec < 172800) rel = 'a day ago'
  else if (sec < 2592000) rel = `${Math.floor(sec / 86400)} days ago`
  else if (sec < 5184000) rel = 'a month ago'
  else rel = `${Math.floor(sec / 2592000)} months ago`
  return `${rel} by ${owner}`
}

fillIcons()

$('compile').title = `Recompile (${shortcutCompile} or ${shortcutAlt})`
$('compile-shortcut-hint').textContent = `${shortcutCompile} / ${shortcutAlt}`

// =========================================================
// APPLICATION STATE
// =========================================================
let data
let project = null
let editor
let currentView = 'dashboard' // 'dashboard' | 'editor'
let busy = false
let compileQueued = false
let autoCompileTimer = null
let log = 'Compiler ready. Click Recompile or press ' + shortcutCompile + '.'
let parsedLog = { errors: 0, warnings: 0, items: [] }
let showingLogs = false
let showingRawLogs = false
let logFilter = 'all' // 'all' | 'error' | 'warning'
let sections = []
let closedFolders = new Set()
let selectedFolder = ''
let filterQuery = ''
let inlineRenameTarget = null
let assetUrl = null
let layoutMode = 'split'
let draggingNode = null
let uploadTargetFolder = ''

// Dashboard state
let dashFilter = 'all' // 'all' | 'workspace' | 'archived' | 'trashed' | 'tag:<name>'
let dashSearch = ''
let dashSortKey = 'updatedAt' // 'updatedAt' | 'name'
let dashSortDir = 'desc' // 'asc' | 'desc'
let dashSelected = new Set()
let bannerDismissed = false

// Cloud Sync state
let cloudStatus = 'local' // 'local' | 'synced' | 'syncing' | 'needs-auth' | 'error'
let cloudSyncTimer = null
let cloudSyncing = false

// =========================================================
// STATUS & PERSISTENCE + GOOGLE CLOUD AUTO-SYNC
// =========================================================
function setStatus(text, dotColor = 'green') {
  if ($('status')) $('status').textContent = text
  const dot = $('status-dot')
  if (dot) dot.className = 'status-dot ' + dotColor
}

let saving = false
let savePending = false
let saveRequest = Promise.resolve()
let typingMetaTimer = null
let typingSaveTimer = null

function saveSoon(skipCloud = false) {
  clearTimeout(typingSaveTimer)
  typingSaveTimer = null
  savePending = true
  const pillText = $('save')?.querySelector('span')
  if (pillText) pillText.textContent = 'Saving…'
  if (project) project.updatedAt = Date.now()
  if (saving) return saveRequest
  saving = true
  saveRequest = (async () => {
    try {
      while (savePending) {
        savePending = false
        await save()
      }
      if (pillText) {
        pillText.textContent =
          getCurrentUser() && hasActiveToken() ? 'Saved · Cloud' : 'Saved'
      }
      if (!skipCloud && getCurrentUser()) {
        scheduleCloudPush()
      }
    } catch {
      if (pillText) pillText.textContent = 'Save failed'
      setStatus('Browser storage unavailable', 'red')
    } finally {
      saving = false
    }
  })()
  return saveRequest
}

function scheduleCloudPush() {
  if (!navigator.onLine || !getCurrentUser() || !hasActiveToken()) return
  clearTimeout(cloudSyncTimer)
  cloudSyncTimer = setTimeout(() => {
    pushWorkspaceNow()
  }, 2000)
}

async function pushWorkspaceNow() {
  if (!getCurrentUser() || !hasActiveToken() || cloudSyncing) return
  cloudSyncing = true
  cloudStatus = 'syncing'
  renderAccountUI()
  try {
    await pushToGoogleDrive(data)
    cloudStatus = 'synced'
  } catch (err) {
    cloudStatus = 'error'
    console.warn('Cloud push error:', err)
  } finally {
    cloudSyncing = false
    renderAccountUI()
  }
}

async function syncWithGoogleCloud(interactiveIfNeeded = false) {
  const user = getCurrentUser()
  if (!user) return
  if (!hasActiveToken()) {
    const tok = await ensureFreshToken(!interactiveIfNeeded)
    if (!tok) {
      cloudStatus = 'needs-auth'
      renderAccountUI()
      return
    }
  }
  if (cloudSyncing) return
  cloudSyncing = true
  cloudStatus = 'syncing'
  renderAccountUI()
  try {
    const cloudData = await pullFromGoogleDrive()
    if (cloudData) {
      const { changed } = mergeWorkspaces(data, cloudData)
      if (changed) {
        await save()
        if (currentView === 'dashboard') renderDashboard()
        else if (project) {
          const updated = data.projects.find((p) => p.id === project.id)
          if (updated) {
            project = updated
            renderTree()
            renderOutline()
          }
        }
      }
    }
    await pushToGoogleDrive(data)
    cloudStatus = 'synced'
    if (currentView === 'editor') setStatus('Synced with Google Drive', 'green')
  } catch (err) {
    cloudStatus = 'error'
    console.warn('Cloud sync failed:', err)
    if (interactiveIfNeeded) {
      openDialog(
        'Cloud Sync Issue',
        `<p style="margin:0 0 12px;font-size:13.5px;color:#334155">${esc(err.message)}</p>
        <p style="margin:0 0 14px;font-size:12.5px;color:#64748b">Make sure <strong>Google Drive API</strong> is enabled in your Google Cloud Console project.</p>
        <div class="form-actions"><button class="btn-green" data-act="close-dialog">OK</button></div>`,
      )
    }
  } finally {
    cloudSyncing = false
    renderAccountUI()
  }
}

function renderAccountUI() {
  const user = getCurrentUser()
  const banner = $('dash-sync-banner')
  if (banner) banner.hidden = Boolean(user) || bannerDismissed

  // Dashboard cloud badge
  const badge = $('dash-cloud-badge')
  if (badge) {
    if (!user) {
      badge.className = 'cloud-badge local'
      badge.innerHTML = `${icon('cloudoff', 13)}<span>Local storage</span>`
    } else if (cloudStatus === 'syncing') {
      badge.className = 'cloud-badge syncing'
      badge.innerHTML = `${icon('refresh', 13)}<span>Syncing to Google Drive…</span>`
    } else if (cloudStatus === 'synced') {
      badge.className = 'cloud-badge synced'
      badge.innerHTML = `${icon('cloud', 13)}<span>Synced with Google</span>`
    } else if (cloudStatus === 'needs-auth') {
      badge.className = 'cloud-badge local'
      badge.innerHTML = `${icon('cloud', 13)}<span>Reconnect Google to sync</span>`
    } else {
      badge.className = 'cloud-badge error'
      badge.innerHTML = `${icon('warning', 13)}<span>Sync paused</span>`
    }
  }

  // Dashboard top-right Google button
  const topSlot = $('dash-google-top')
  if (topSlot) {
    if (!user) {
      topSlot.innerHTML = `<button class="google-pill-btn" data-act="google-signin">${googleIcon(15)}<span>Sign in with Google</span></button>`
    } else {
      topSlot.innerHTML = `<button class="google-pill-btn" data-act="account-menu">
        ${user.picture ? `<img class="acct-avatar-sm" src="${esc(user.picture)}" alt="" referrerpolicy="no-referrer" />` : icon('user', 15)}
        <span>${esc(user.name.split(' ')[0])}</span>
        ${icon('down', 13)}
      </button>`
    }
  }

  // Dashboard sidebar bottom account box
  const sideSlot = $('dash-account')
  if (sideSlot) {
    if (!user) {
      sideSlot.innerHTML = `<button class="dash-signin-full" data-act="google-signin">
        ${googleIcon(16)}
        <span>Sign in with Google</span>
      </button>
      <div style="margin-top:6px;text-align:center;font-size:11px;color:#6b7280">
        Save &amp; sync across accounts
      </div>`
    } else {
      sideSlot.innerHTML = `<div class="dash-account-row">
        ${user.picture ? `<img class="acct-avatar" src="${esc(user.picture)}" alt="" referrerpolicy="no-referrer" />` : `<span class="acct-avatar" style="display:grid;place-items:center;background:#e6f4e6;color:#138a07">${icon('user', 16)}</span>`}
        <div class="acct-meta">
          <strong>${esc(user.name)}</strong>
          <small>${esc(user.email)}</small>
        </div>
        <button class="tb-btn icon-only" data-act="account-menu" title="Account options" aria-label="Account options">
          ${icon('more', 15)}
        </button>
      </div>`
    }
  }

  // Editor topbar account button
  const edBtn = $('editor-account-btn')
  if (edBtn) {
    edBtn.classList.toggle('signed-in', Boolean(user))
    if (!user) {
      edBtn.innerHTML = `${googleIcon(14)}<span class="hide-sm">Sign in</span>`
    } else {
      edBtn.innerHTML = `${user.picture ? `<img class="acct-avatar-sm" src="${esc(user.picture)}" alt="" referrerpolicy="no-referrer" />` : icon('user', 14)}<span class="hide-sm">${esc(user.name.split(' ')[0])}</span>`
    }
  }
}

function openGoogleSetupModal(errorMsg = '') {
  const origin = window.location.origin
  const currentCid = getGoogleClientId()
  const fromEnv = isClientIdFromEnv()
  openDialog(
    'Connect Google Account Sync',
    `<p style="margin:0 0 12px;font-size:13.5px;color:#334155">
      Sign in with Google saves your OpenTeX projects privately in your Google Drive <strong>App Data</strong> folder — zero database server needed, works directly on Vercel.
    </p>
    <ol class="setup-steps">
      <li>Open <a href="https://console.cloud.google.com/apis/library/drive.googleapis.com" target="_blank" rel="noopener" style="color:#138a07;font-weight:600">Google Cloud Console</a> and enable <strong>Google Drive API</strong>.</li>
      <li>Create an <strong>OAuth 2.0 Client ID (Web application)</strong> under <em>APIs &amp; Services → Credentials</em>.</li>
      <li>Add this URL under <strong>Authorized JavaScript origins</strong>:
        <div class="origin-copy-row">
          <code id="origin-url">${esc(origin)}</code>
          <button type="button" class="btn-ghost" data-act="copy-origin">${icon('clipboard', 13)} Copy</button>
        </div>
      </li>
      <li>Paste your Client ID below (or set <code>VITE_GOOGLE_CLIENT_ID</code> in Vercel Environment Variables).</li>
    </ol>
    <form id="google-client-form" class="form">
      <label>
        Google OAuth Web Client ID
        <input name="clientId" value="${esc(currentCid)}" placeholder="1234567890-abcdef.apps.googleusercontent.com" ${fromEnv ? 'disabled' : 'required'} />
      </label>
      ${fromEnv ? '<div style="font-size:12px;color:#0f7005">Configured via Vercel/Vite <code>VITE_GOOGLE_CLIENT_ID</code> environment variable.</div>' : ''}
      <div class="message">${esc(errorMsg)}</div>
      <div class="form-actions">
        <button type="button" class="btn-ghost" data-act="close-dialog">Cancel</button>
        ${!fromEnv && currentCid ? '<button type="button" class="btn-ghost danger-text" data-act="clear-client-id">Clear</button>' : ''}
        <button class="btn-green" type="submit">${googleIcon(14)} Save &amp; Sign in with Google</button>
      </div>
    </form>`,
  )
}

async function handleGoogleSignIn(promptMode = 'select_account') {
  try {
    const prevUser = getCurrentUser()
    const profile = await signInWithGoogle({ prompt: promptMode })
    closeDialog()

    // Switch to this Google account's isolated IndexedDB workspace
    const guestProjects = !prevUser ? await getGuestProjectsSnapshot() : []
    data = await loadProjects(profile.sub)
    syncSettingsUI()

    // Pull existing cloud projects from Google Drive and merge
    cloudStatus = 'syncing'
    renderAccountUI()
    try {
      const cloudData = await pullFromGoogleDrive()
      if (cloudData) {
        mergeWorkspaces(data, cloudData)
      }
      // If user just signed in from Guest and has local non-default projects not in cloud, import them safely
      if (guestProjects.length) {
        const existingIds = new Set(data.projects.map((p) => p.id))
        let imported = 0
        for (const gp of guestProjects) {
          if (gp.trashed) continue
          if (
            !existingIds.has(gp.id) &&
            !(
              gp.name === 'Signal analysis' &&
              !gp.dirty &&
              data.projects.some((p) => p.name === 'Signal analysis')
            )
          ) {
            data.projects.push({ ...gp, owner: profile.name || 'You' })
            imported++
          }
        }
        if (imported > 0) await save()
      }
      await save()
      await pushToGoogleDrive(data)
      cloudStatus = 'synced'
    } catch (syncErr) {
      cloudStatus = 'error'
      console.warn('Initial Drive sync failed:', syncErr)
    }

    renderAccountUI()
    if (currentView === 'dashboard') {
      dashSelected.clear()
      renderDashboard()
    } else {
      const match = data.projects.find((p) => p.id === project?.id)
      if (match) openProjectInEditor(match, false)
      else goHome(true)
    }
  } catch (err) {
    if (err.code === 'MISSING_CLIENT_ID') {
      openGoogleSetupModal()
    } else {
      openGoogleSetupModal(err.message)
    }
  }
}

async function handleSignOut() {
  signOutGoogle()
  cloudStatus = 'local'
  data = await loadProjects('guest')
  syncSettingsUI()
  renderAccountUI()
  dashSelected.clear()
  goHome(true)
}

function openAccountMenu(anchorEl) {
  const user = getCurrentUser()
  if (!user) {
    handleGoogleSignIn()
    return
  }
  const rect = anchorEl.getBoundingClientRect()
  showContextMenu(rect.right - 210, rect.bottom + 6, [
    {
      id: 'sync',
      icon: 'refresh',
      label: hasActiveToken() ? 'Sync now with Google Drive' : 'Reconnect & Sync now',
      action: () => syncWithGoogleCloud(true),
    },
    {
      id: 'switch',
      icon: 'user',
      label: 'Switch Google account',
      action: () => handleGoogleSignIn('select_account'),
    },
    {
      id: 'setup',
      icon: 'settings',
      label: 'Google Cloud settings',
      action: () => openGoogleSetupModal(),
    },
    'sep',
    {
      id: 'signout',
      icon: 'logout',
      label: 'Sign out',
      danger: true,
      action: () => handleSignOut(),
    },
  ])
}

// =========================================================
// MODAL HELPERS
// =========================================================
function openDialog(title, html) {
  $('dialog-title').textContent = title
  $('dialog-body').innerHTML = html
  if (!$('dialog').open) $('dialog').showModal()
  const firstInput = $('dialog-body').querySelector('input:not([disabled]), select')
  if (firstInput) {
    firstInput.focus()
    if (firstInput.select) firstInput.select()
  }
}

function closeDialog() {
  if ($('dialog').open) $('dialog').close()
}

// =========================================================
// SPA ROUTING (Home Dashboard '/'  <-->  Editor '/project/:id')
// =========================================================
function getRouteProjectId() {
  const m = window.location.pathname.match(/^\/project\/([^/]+)\/?$/)
  return m ? decodeURIComponent(m[1]) : null
}

function goHome(push = true) {
  currentView = 'dashboard'
  closeMenu()
  hideContextMenu()
  toggleCompilePopover(false)
  $('editor-view').hidden = true
  $('dashboard-view').hidden = false
  document.body.classList.add('view-dashboard')
  document.title = 'Your Projects — OpenTeX'
  if (push && window.location.pathname !== '/') {
    history.pushState({ view: 'dashboard' }, '', '/')
  }
  renderDashboard()
}

function openProjectInEditor(p, push = true) {
  if (!p) return goHome(push)
  currentView = 'editor'
  $('dashboard-view').hidden = true
  $('editor-view').hidden = false
  document.body.classList.remove('view-dashboard', 'dash-sidebar-open')
  if (push) {
    const targetUrl = `/project/${encodeURIComponent(p.id)}`
    if (window.location.pathname !== targetUrl) {
      history.pushState({ view: 'editor', projectId: p.id }, '', targetUrl)
    }
  }
  setProject(p)
}

window.addEventListener('popstate', () => {
  if (!data) return
  const pid = getRouteProjectId()
  if (pid) {
    const found = data.projects.find((p) => p.id === pid && !p.trashed)
    if (found) openProjectInEditor(found, false)
    else goHome(false)
  } else {
    goHome(false)
  }
})

// =========================================================
// OVERLEAF HOME PROJECTS DASHBOARD RENDERING & ACTIONS
// =========================================================
function getFilteredDashboardProjects() {
  const q = dashSearch.trim().toLowerCase()
  const list = (data.projects || []).filter((p) => {
    if (dashFilter === 'trashed') {
      if (!p.trashed) return false
    } else if (dashFilter === 'archived') {
      if (!p.archived || p.trashed) return false
    } else if (dashFilter.startsWith('tag:')) {
      const tag = dashFilter.slice(4)
      if (p.trashed || !(p.tags || []).includes(tag)) return false
    } else {
      // 'all' or 'workspace'
      if (p.trashed || p.archived) return false
    }
    if (q) {
      const hay = `${p.name} ${p.owner || ''} ${(p.tags || []).join(' ')}`.toLowerCase()
      if (!hay.includes(q)) return false
    }
    return true
  })

  list.sort((a, b) => {
    let cmp = 0
    if (dashSortKey === 'name') {
      cmp = a.name.localeCompare(b.name)
    } else {
      cmp = (a.updatedAt || 0) - (b.updatedAt || 0)
    }
    return dashSortDir === 'asc' ? cmp : -cmp
  })
  return list
}

function renderDashboard() {
  if (!data) return

  const activeProjects = data.projects.filter((p) => !p.trashed && !p.archived)
  const archivedProjects = data.projects.filter((p) => !p.trashed && p.archived)
  const trashedProjects = data.projects.filter((p) => p.trashed)

  $('count-all').textContent = String(activeProjects.length)
  $('count-archived').textContent = String(archivedProjects.length)
  $('count-archived').hidden = archivedProjects.length === 0
  $('count-trashed').textContent = String(trashedProjects.length)
  $('count-trashed').hidden = trashedProjects.length === 0
  $('dash-empty-trash').hidden =
    dashFilter !== 'trashed' || trashedProjects.length === 0

  // Nav active highlight
  document.querySelectorAll('.dash-nav-item[data-dash-filter]').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.dashFilter === dashFilter)
  })

  // Render tags sidebar list
  const tagsList = $('dash-tags-list')
  const allTags = data.tags || []
  tagsList.innerHTML = allTags.length
    ? allTags
        .map((t) => {
          const count = data.projects.filter(
            (p) => !p.trashed && (p.tags || []).includes(t),
          ).length
          const isActive = dashFilter === 'tag:' + t
          return `<div class="dash-tag-row">
            <button class="dash-nav-item ${isActive ? 'active' : ''}" data-dash-filter="tag:${esc(t)}">
              ${icon('tag', 14)}
              <span>${esc(t)}</span>
              <span class="dash-count">${count}</span>
            </button>
            <button class="dash-tag-del" data-del-tag="${esc(t)}" title="Remove tag">${icon('x', 13)}</button>
          </div>`
        })
        .join('')
    : '<div class="dash-tags-empty">No tags yet</div>'

  // Heading
  const headingMap = {
    all: 'All projects',
    workspace: 'Your workspace',
    archived: 'Archive',
    trashed: 'Trash',
  }
  $('dash-heading').textContent = dashFilter.startsWith('tag:')
    ? `# ${dashFilter.slice(4)}`
    : headingMap[dashFilter] || 'All projects'

  // Sort indicators
  $('sort-name').textContent =
    dashSortKey === 'name' ? (dashSortDir === 'asc' ? '↑' : '↓') : ''
  $('sort-updatedAt').textContent =
    dashSortKey === 'updatedAt' ? (dashSortDir === 'asc' ? '↑' : '↓') : ''
  document.querySelectorAll('.sort-btn').forEach((b) => {
    b.classList.toggle('active', b.dataset.sort === dashSortKey)
  })

  // Table rows
  const items = getFilteredDashboardProjects()
  const visibleIds = new Set(items.map((p) => p.id))
  for (const id of [...dashSelected]) {
    if (!visibleIds.has(id)) dashSelected.delete(id)
  }

  const tbody = $('dash-tbody')
  const emptyEl = $('dash-empty')
  const ownerDefault = getCurrentUser()?.name || 'You'

  if (!items.length) {
    tbody.innerHTML = ''
    emptyEl.hidden = false
    if (dashSearch.trim()) {
      emptyEl.innerHTML = `<p>No projects matching "<strong>${esc(dashSearch)}</strong>".</p>`
    } else if (dashFilter === 'archived') {
      emptyEl.innerHTML = `${icon('archive', 28)}<p>No archived projects yet.</p>`
    } else if (dashFilter === 'trashed') {
      emptyEl.innerHTML = `${icon('trash', 28)}<p>Trash is empty.</p>`
    } else if (dashFilter.startsWith('tag:')) {
      emptyEl.innerHTML = `${icon('tag', 28)}<p>No projects with tag <strong>${esc(dashFilter.slice(4))}</strong>.</p>`
    } else {
      emptyEl.innerHTML = `${icon('allprojects', 30)}<p>You have no projects yet.</p>
        <button class="btn-green" data-new-template="blank">Create your first project</button>`
    }
  } else {
    emptyEl.hidden = true
    tbody.innerHTML = items
      .map((p) => {
        const checked = dashSelected.has(p.id)
        const owner = p.owner === 'You' ? 'You' : p.owner || ownerDefault
        const tagsHtml = (p.tags || [])
          .map((t) => `<span class="proj-tag-chip">${esc(t)}</span>`)
          .join('')
        const actionsHtml = p.trashed
          ? `<button class="tb-btn icon-only" data-proj-restore="${esc(p.id)}" title="Restore project">${icon('unarchive', 15)}</button>
             <button class="tb-btn icon-only" data-proj-destroy="${esc(p.id)}" title="Delete forever" style="color:#dc2626">${icon('trash', 15)}</button>`
          : `<button class="tb-btn icon-only" data-proj-rename="${esc(p.id)}" title="Rename">${icon('rename', 14)}</button>
             <button class="tb-btn icon-only" data-proj-copy="${esc(p.id)}" title="Make a copy">${icon('copy', 14)}</button>
             <button class="tb-btn icon-only" data-proj-zip="${esc(p.id)}" title="Download .zip">${icon('download', 14)}</button>
             <button class="tb-btn icon-only" data-proj-tag="${esc(p.id)}" title="Manage tags">${icon('tag', 14)}</button>
             <button class="tb-btn icon-only" data-proj-archive="${esc(p.id)}" title="${p.archived ? 'Unarchive' : 'Archive'}">${icon(p.archived ? 'unarchive' : 'archive', 14)}</button>
             <button class="tb-btn icon-only" data-proj-trash="${esc(p.id)}" title="Move to Trash" style="color:#dc2626">${icon('trash', 14)}</button>`

        return `<tr class="${checked ? 'row-selected' : ''}">
          <td class="col-check">
            <input type="checkbox" class="dash-row-check" data-check-id="${esc(p.id)}" ${checked ? 'checked' : ''} aria-label="Select ${esc(p.name)}" />
          </td>
          <td class="col-title">
            <div class="proj-title-cell">
              <button class="proj-title-link" data-open-proj="${esc(p.id)}">${esc(p.name)}</button>
              ${tagsHtml}
            </div>
          </td>
          <td class="col-owner">${esc(owner)}</td>
          <td class="col-modified">${esc(formatRelativeOverleaf(p.updatedAt, owner))}</td>
          <td class="col-actions">
            <div class="proj-row-actions">${actionsHtml}</div>
          </td>
        </tr>`
      })
      .join('')
  }

  // Select all checkbox state
  const selAll = $('dash-select-all')
  selAll.checked = items.length > 0 && dashSelected.size === items.length
  selAll.indeterminate =
    dashSelected.size > 0 && dashSelected.size < items.length

  // Bulk actions bar
  const bulkBar = $('dash-bulk-bar')
  if (dashSelected.size === 0) {
    bulkBar.hidden = true
  } else {
    bulkBar.hidden = false
    $('dash-bulk-count').textContent = `${dashSelected.size} selected`
    $('dash-bulk-actions').innerHTML =
      dashFilter === 'trashed'
        ? `<button class="btn-ghost" data-bulk="restore">${icon('unarchive', 13)} Restore</button>
           <button class="btn-ghost danger-text" data-bulk="destroy">${icon('trash', 13)} Delete forever</button>`
        : `<button class="btn-ghost" data-bulk="archive">${icon(dashFilter === 'archived' ? 'unarchive' : 'archive', 13)} ${dashFilter === 'archived' ? 'Unarchive' : 'Archive'}</button>
           <button class="btn-ghost" data-bulk="tag">${icon('tag', 13)} Add tag</button>
           <button class="btn-ghost" data-bulk="zip">${icon('download', 13)} Download ZIP</button>
           <button class="btn-ghost danger-text" data-bulk="trash">${icon('trash', 13)} Move to Trash</button>`
  }

  renderAccountUI()
}

function toggleNewProjectMenu(force) {
  const menu = $('new-project-menu')
  const show = force !== undefined ? force : menu.hidden
  menu.hidden = !show
  $('dash-new-project-btn').setAttribute('aria-expanded', String(show))
}

function openCreateProjectModal(defaultTemplate = 'blank') {
  toggleNewProjectMenu(false)
  const names = {
    blank: 'Untitled Project',
    ieee: 'Research Paper',
    bangla: 'বাংলা নথি',
    sample: 'Signal analysis',
  }
  openDialog(
    'New Project',
    `<form class="form" id="new-project-form">
      <label>
        Project name
        <input name="name" value="${esc(names[defaultTemplate] || 'Untitled Project')}" required maxlength="80" />
      </label>
      <label>
        Template
        <select name="template">
          <option value="blank" ${defaultTemplate === 'blank' ? 'selected' : ''}>Blank project</option>
          <option value="ieee" ${defaultTemplate === 'ieee' ? 'selected' : ''}>Two-column academic paper</option>
          <option value="bangla" ${defaultTemplate === 'bangla' ? 'selected' : ''}>বাংলা · Bangla XeLaTeX article</option>
          <option value="sample" ${defaultTemplate === 'sample' ? 'selected' : ''}>Signal analysis (Fourier Series sample)</option>
        </select>
      </label>
      <div class="form-actions">
        <button type="button" class="btn-ghost" data-act="close-dialog">Cancel</button>
        <button class="btn-green" type="submit">Create</button>
      </div>
    </form>`,
  )
}

function openTemplatesGallery() {
  openDialog(
    'Starter Templates',
    `<div class="templates-grid">
      <button class="template-card" data-new-template="blank">
        <strong>Blank Article</strong>
        <small>Minimal LaTeX article ready to write and compile with XeLaTeX.</small>
      </button>
      <button class="template-card" data-new-template="ieee">
        <strong>Academic Paper (2-Column)</strong>
        <small>Two-column paper with abstract, equations, table, and BibTeX references.</small>
      </button>
      <button class="template-card" data-new-template="bangla">
        <strong>বাংলা · Bangla XeLaTeX</strong>
        <small>Preconfigured Noto Serif Bengali fontspec template for native Bangla typesetting.</small>
      </button>
      <button class="template-card" data-new-template="sample">
        <strong>Signal Analysis Sample</strong>
        <small>Multi-file research notes with preamble, equation, and embedded vector PDF figure.</small>
      </button>
    </div>`,
  )
}

function openRenameProjectModal(projId) {
  const p = data.projects.find((x) => x.id === projId)
  if (!p) return
  openDialog(
    'Rename Project',
    `<form class="form" id="rename-project-form" data-id="${esc(p.id)}">
      <label>
        Project title
        <input name="name" value="${esc(p.name)}" required maxlength="80" />
      </label>
      <div class="form-actions">
        <button type="button" class="btn-ghost" data-act="close-dialog">Cancel</button>
        <button class="btn-green" type="submit">Rename</button>
      </div>
    </form>`,
  )
}

function openNewTagModal() {
  openDialog(
    'New Tag',
    `<form class="form" id="new-tag-form">
      <label>
        Tag name
        <input name="tag" placeholder="e.g. Math, Research, Thesis" required maxlength="32" />
      </label>
      <div class="message"></div>
      <div class="form-actions">
        <button type="button" class="btn-ghost" data-act="close-dialog">Cancel</button>
        <button class="btn-green" type="submit">Create tag</button>
      </div>
    </form>`,
  )
}

function openAssignTagsModal(projectIds) {
  const tags = data.tags || []
  const targets = data.projects.filter((p) => projectIds.includes(p.id))
  const single = targets.length === 1 ? targets[0] : null
  openDialog(
    single ? `Tags for "${single.name}"` : `Add tag to ${targets.length} projects`,
    `<form class="form" id="assign-tags-form" data-ids="${esc(projectIds.join(','))}">
      ${
        tags.length
          ? `<div style="display:grid;gap:8px">
              ${tags
                .map((t) => {
                  const checked = single ? (single.tags || []).includes(t) : false
                  return `<label class="checkbox-row">
                    <input type="checkbox" name="tags" value="${esc(t)}" ${checked ? 'checked' : ''} />
                    <span>${esc(t)}</span>
                  </label>`
                })
                .join('')}
            </div>`
          : '<p style="margin:0;font-size:13px;color:#64748b">No tags created yet. Type a new tag name below.</p>'
      }
      <label>
        Or create &amp; apply new tag
        <input name="newTag" placeholder="Optional new tag" maxlength="32" />
      </label>
      <div class="form-actions">
        <button type="button" class="btn-ghost" data-act="close-dialog">Cancel</button>
        <button class="btn-green" type="submit">Save tags</button>
      </div>
    </form>`,
  )
}

// =========================================================
// ALL FOLDERS & TREE HELPERS (EDITOR)
// =========================================================
function getAllFolders() {
  const set = new Set()
  const addAncestors = (dir) => {
    if (!dir) return
    const parts = dir.split('/')
    for (let i = 1; i <= parts.length; i++) {
      set.add(parts.slice(0, i).join('/'))
    }
  }
  for (const f of project.folders || []) addAncestors(f)
  for (const p of Object.keys(project.files)) {
    const dir = parentDir(p)
    if (dir) addAncestors(dir)
  }
  return [...set].sort((a, b) => a.localeCompare(b))
}

function ensureFolderPath(dir) {
  if (!dir) return
  if (!Array.isArray(project.folders)) project.folders = []
  const parts = dir.split('/')
  for (let i = 1; i <= parts.length; i++) {
    const sub = parts.slice(0, i).join('/')
    if (!project.folders.includes(sub)) project.folders.push(sub)
  }
}

function buildTreeModel() {
  const root = { folders: new Map(), files: [] }
  const q = filterQuery.trim().toLowerCase()

  const ensureDirNode = (dirPath) => {
    let cur = root
    if (!dirPath) return cur
    for (const part of dirPath.split('/')) {
      if (!cur.folders.has(part)) {
        cur.folders.set(part, { folders: new Map(), files: [] })
      }
      cur = cur.folders.get(part)
    }
    return cur
  }

  if (!q) {
    for (const folder of getAllFolders()) ensureDirNode(folder)
  }

  for (const path of Object.keys(project.files)) {
    if (q && !path.toLowerCase().includes(q)) continue
    const dir = parentDir(path)
    const node = ensureDirNode(dir)
    node.files.push({ name: baseName(path), path })
  }

  return root
}

function renderTree() {
  if (!project) return
  const root = buildTreeModel()
  const q = filterQuery.trim()

  function renderNode(node, prefix = '', depth = 0) {
    const folderNames = [...node.folders.keys()].sort((a, b) =>
      a.localeCompare(b),
    )
    const sortedFiles = [...node.files].sort((a, b) =>
      a.name.localeCompare(b.name),
    )

    let html = ''
    for (const name of folderNames) {
      const folderPath = prefix ? `${prefix}/${name}` : name
      const closed = !q && closedFolders.has(folderPath)
      const isSelected = selectedFolder === folderPath
      const padLeft = 10 + depth * 14
      const isRenaming =
        inlineRenameTarget &&
        inlineRenameTarget.type === 'folder' &&
        inlineRenameTarget.path === folderPath

      html += `<div class="file-row is-folder ${isSelected ? 'folder-selected' : ''}" role="treeitem" aria-expanded="${!closed}" data-folder="${esc(folderPath)}" draggable="${!isRenaming}" style="padding-left:${padLeft}px">
        <span class="row-caret">${icon(closed ? 'right' : 'down', 12)}</span>
        <span class="row-icon">${icon(closed ? 'folder' : 'folderopen', 15)}</span>
        ${
          isRenaming
            ? `<input class="inline-rename-input" id="inline-rename" value="${esc(name)}" data-orig="${esc(folderPath)}" data-kind="folder" />`
            : `<span class="row-name">${esc(name)}</span>`
        }
        ${
          !isRenaming
            ? `<button class="row-more" data-more-path="${esc(folderPath)}" data-more-type="folder" title="Folder actions" aria-label="Folder actions">${icon('more', 14)}</button>`
            : ''
        }
      </div>`

      if (!closed) {
        html += renderNode(node.folders.get(name), folderPath, depth + 1)
      }
    }

    for (const f of sortedFiles) {
      const isSelected = project.active === f.path
      const isMain = project.mainFile === f.path
      const padLeft = 24 + depth * 14
      const isRenaming =
        inlineRenameTarget &&
        inlineRenameTarget.type === 'file' &&
        inlineRenameTarget.path === f.path

      html += `<div class="file-row is-file ${isSelected ? 'selected' : ''}" role="treeitem" data-file="${esc(f.path)}" draggable="${!isRenaming}" style="padding-left:${padLeft}px">
        <span class="row-icon">${icon(fileIcon(f.path), 15)}</span>
        ${
          isRenaming
            ? `<input class="inline-rename-input" id="inline-rename" value="${esc(f.name)}" data-orig="${esc(f.path)}" data-kind="file" />`
            : `<span class="row-name">${esc(f.name)}</span>`
        }
        ${isMain && !isRenaming ? '<span class="main-dot" title="Main document">main</span>' : ''}
        ${
          !isRenaming
            ? `<button class="row-more" data-more-path="${esc(f.path)}" data-more-type="file" title="File actions" aria-label="File actions">${icon('more', 14)}</button>`
            : ''
        }
      </div>`
    }

    return html
  }

  const content = renderNode(root)
  $('files').innerHTML =
    content ||
    `<div class="tree-empty">${q ? 'No matching files.' : 'No files yet. Click + to create one.'}</div>`

  if (inlineRenameTarget) {
    const inp = $('inline-rename')
    if (inp) {
      inp.focus()
      const dot = inp.value.lastIndexOf('.')
      if (inlineRenameTarget.type === 'file' && dot > 0) {
        inp.setSelectionRange(0, dot)
      } else {
        inp.select()
      }
    }
  }
}

// =========================================================
// FILE OUTLINE & WORD COUNT
// =========================================================
function renderOutline() {
  if (!project) return
  sections = []
  const orderedPaths = Object.keys(project.files).sort((a, b) =>
    a === project.mainFile ? -1 : b === project.mainFile ? 1 : a.localeCompare(b),
  )

  for (const path of orderedPaths) {
    const text = project.files[path]
    if (typeof text !== 'string' || !path.endsWith('.tex')) continue
    for (const match of text.matchAll(
      /^\s*\\(part|chapter|section|subsection|subsubsection)\*?(?:\[[^\]]*\])?\{([^{}]+)\}/gm,
    )) {
      const cmd = match[1]
      const level =
        cmd === 'part' || cmd === 'chapter' || cmd === 'section'
          ? 1
          : cmd === 'subsection'
            ? 2
            : 3
      sections.push({ path, index: match.index, title: match[2].trim(), level })
    }
  }

  $('outline').innerHTML = sections.length
    ? sections
        .map(
          (s, i) =>
            `<button class="outline-row lvl-${s.level}" data-section="${i}" title="${esc(s.path)}">${esc(s.title)}</button>`,
        )
        .join('')
    : '<div class="outline-empty">No sections in this project</div>'
}

function countLatexWords(tex) {
  if (typeof tex !== 'string') {
    return { words: 0, headers: 0, math: 0, chars: 0 }
  }
  const noComments = tex.replace(/(^|[^\\])%.*/gm, '$1')
  const bodyMatch = noComments.match(
    /\\begin\{document\}([\s\S]*?)(?:\\end\{document\}|$)/,
  )
  const body = bodyMatch ? bodyMatch[1] : noComments

  let headers = 0
  for (const m of body.matchAll(
    /\\(?:part|chapter|section|subsection|subsubsection)\*?\{([^{}]+)\}/g,
  )) {
    headers += (m[1].trim().match(/\S+/g) || []).length
  }

  const mathMatches =
    body.match(
      /\$\$[\s\S]*?\$\$|\$[^$]+\$|\\begin\{(?:equation|align|gather|multline)\*?\}[\s\S]*?\\end\{(?:equation|align|gather|multline)\*?\}/g,
    ) || []
  const math = mathMatches.length

  const stripped = body
    .replace(
      /\\begin\{(?:equation|align|gather|multline)\*?\}[\s\S]*?\\end\{(?:equation|align|gather|multline)\*?\}/g,
      ' ',
    )
    .replace(/\$\$[\s\S]*?\$\$|\$[^$]+\$/g, ' ')
    .replace(/\\(?:begin|end)\{[^}]+\}(?:\[[^\]]*\])?/g, ' ')
    .replace(
      /\\(?:label|ref|eqref|cite|usepackage|input|include|includegraphics|documentclass|bibliography|bibliographystyle|vspace|hspace|setlength)\*?(?:\[[^\]]*\])?\{[^}]*\}/g,
      ' ',
    )
    .replace(/\\[a-zA-Z@]+\*?/g, ' ')
    .replace(/[{}[\]~\\]/g, ' ')

  const words = (stripped.match(/[\p{L}\p{N}]+(?:['’-][\p{L}\p{N}]+)*/gu) || [])
    .length
  return {
    words,
    headers,
    math,
    chars: stripped.replace(/\s+/g, ' ').trim().length,
  }
}

function updateWordCountStatus() {
  const cur = project?.files?.[project.active]
  if (typeof cur === 'string') {
    const { words } = countLatexWords(cur)
    $('word-count-status').textContent = `${words} ${words === 1 ? 'word' : 'words'}`
  } else {
    $('word-count-status').textContent = 'Binary asset'
  }
}

function openWordCountDialog() {
  const activeStats = countLatexWords(project.files[project.active])
  let totalWords = 0
  let totalHeaders = 0
  let totalMath = 0
  let totalChars = 0
  let texCount = 0
  for (const [path, content] of Object.entries(project.files)) {
    if (typeof content === 'string' && path.endsWith('.tex')) {
      texCount++
      const s = countLatexWords(content)
      totalWords += s.words
      totalHeaders += s.headers
      totalMath += s.math
      totalChars += s.chars
    }
  }
  openDialog(
    'Word Count',
    `<div class="divider-title">Project total (${texCount} .tex ${texCount === 1 ? 'file' : 'files'})</div>
    <div class="wc-grid">
      <div class="wc-stat"><b>${totalWords}</b><span>Words in text</span></div>
      <div class="wc-stat"><b>${totalHeaders}</b><span>Words in headers</span></div>
      <div class="wc-stat"><b>${totalMath}</b><span>Math blocks</span></div>
      <div class="wc-stat"><b>${totalChars}</b><span>Characters</span></div>
    </div>
    <div class="divider-title">Current file (${esc(project.active)})</div>
    <div class="wc-grid">
      <div class="wc-stat"><b>${activeStats.words}</b><span>Words in file</span></div>
      <div class="wc-stat"><b>${activeStats.chars}</b><span>Characters</span></div>
    </div>`,
  )
}

// =========================================================
// OPENING FILES & RICH BINARY ASSET PREVIEW
// =========================================================
function getEditorOpts() {
  return {
    numbers: data.numbers,
    wordWrap: data.wordWrap,
    theme: data.theme,
    autoCloseBrackets: data.autoCloseBrackets,
  }
}

async function openFile(path, persist = true) {
  if (!project || !Object.hasOwn(project.files, path)) return
  project.active = path
  selectedFolder = parentDir(path)
  if (!project.tabs.includes(path)) project.tabs.push(path)

  const content = project.files[path]
  const isBinary = typeof content !== 'string'

  $('active-file-badge').textContent = path
  $('active-file-badge').title = path
  if ($('status-file')) $('status-file').textContent = path
  $('file-type').textContent = isBinary
    ? path.toLowerCase().endsWith('.pdf')
      ? 'PDF Asset'
      : 'Asset'
    : path.endsWith('.bib')
      ? 'BibTeX'
      : path.endsWith('.sty') || path.endsWith('.cls')
        ? 'LaTeX Style'
        : 'LaTeX'

  $('editor-fmt-bar')
    .querySelectorAll('button')
    .forEach((b) => (b.disabled = isBinary))

  $('asset-viewer').hidden = !isBinary
  $('editor').hidden = isBinary

  if (assetUrl) {
    URL.revokeObjectURL(assetUrl)
    assetUrl = null
  }

  if (isBinary) {
    await renderBinaryAsset(path, content)
  } else {
    editor.open(path, content, getEditorOpts())
  }

  renderTree()
  renderOutline()
  updateWordCountStatus()
  if (persist) saveSoon()
}

async function renderBinaryAsset(path, bytes) {
  const viewer = $('asset-viewer')
  const name = baseName(path)
  const lower = path.toLowerCase()
  const mime = lower.endsWith('.pdf')
    ? 'application/pdf'
    : lower.endsWith('.png')
      ? 'image/png'
      : lower.endsWith('.jpg') || lower.endsWith('.jpeg')
        ? 'image/jpeg'
        : lower.endsWith('.gif')
          ? 'image/gif'
          : lower.endsWith('.webp')
            ? 'image/webp'
            : lower.endsWith('.svg')
              ? 'image/svg+xml'
              : 'application/octet-stream'

  assetUrl = URL.createObjectURL(new Blob([bytes], { type: mime }))
  $('position').textContent = formatBytes(bytes.byteLength)

  const isImg = IMAGE_EXT_RE.test(lower)
  const isPdf = lower.endsWith('.pdf')
  const canInclude = isImg || isPdf

  viewer.innerHTML = `<div class="asset-card">
    <div id="asset-stage"></div>
    <div class="asset-meta">
      <strong>${esc(path)}</strong>
      <span>${formatBytes(bytes.byteLength)}</span>
      <span id="asset-extra"></span>
    </div>
    <div class="asset-actions">
      <a class="btn-green" href="${assetUrl}" download="${esc(name)}">${icon('download', 14)} Download</a>
      ${canInclude ? `<button class="btn-ghost" data-copy-include="${esc(path)}">${icon('clipboard', 14)} Copy \\includegraphics</button>` : ''}
      <button class="btn-ghost" data-rename-active="${esc(path)}">${icon('rename', 14)} Rename</button>
    </div>
  </div>`

  const stage = $('asset-stage')
  if (isImg) {
    const img = document.createElement('img')
    img.className = 'asset-preview-img'
    img.src = assetUrl
    img.alt = name
    img.onload = () => {
      const extra = $('asset-extra')
      if (extra && stage.isConnected) extra.textContent = `${img.naturalWidth} × ${img.naturalHeight} px`
    }
    stage.appendChild(img)
  } else if (isPdf) {
    stage.textContent = 'Rendering PDF preview…'
    try {
      const { canvas, numPages } = await renderAssetPdf(bytes, viewer)
      if (project?.active === path && stage.isConnected) {
        stage.replaceChildren(canvas)
        const extra = $('asset-extra')
        if (extra)
          extra.textContent = `${numPages} ${numPages === 1 ? 'page' : 'pages'}`
      }
    } catch {
      stage.textContent = 'Preview unavailable for this PDF.'
    }
  } else {
    stage.innerHTML = `<div style="padding:20px;color:#64748b">${icon('blank', 36)}</div>`
  }
}

// =========================================================
// FILE & FOLDER CRUD (FULL OVERLEAF FILE MANAGEMENT)
// =========================================================
function openNewFileModal(dir = selectedFolder) {
  const prefix = dir ? dir + '/' : ''
  openDialog(
    'New File',
    `<form id="new-file-form" class="form">
      <label>
        File name or path
        <input name="path" value="${esc(prefix)}" placeholder="sections/methods.tex" required maxlength="200" />
      </label>
      <div class="message"></div>
      <div class="form-actions">
        <button type="button" class="btn-ghost" data-act="close-dialog">Cancel</button>
        <button class="btn-green" type="submit">Create</button>
      </div>
    </form>`,
  )
  const inp = $('dialog-body').querySelector('input[name="path"]')
  if (inp) {
    inp.focus()
    inp.setSelectionRange(inp.value.length, inp.value.length)
  }
}

function openNewFolderModal(dir = selectedFolder) {
  const prefix = dir ? dir + '/' : ''
  openDialog(
    'New Folder',
    `<form id="new-folder-form" class="form">
      <label>
        Folder name or path
        <input name="path" value="${esc(prefix)}" placeholder="sections" required maxlength="180" />
      </label>
      <div class="message"></div>
      <div class="form-actions">
        <button type="button" class="btn-ghost" data-act="close-dialog">Cancel</button>
        <button class="btn-green" type="submit">Create folder</button>
      </div>
    </form>`,
  )
  const inp = $('dialog-body').querySelector('input[name="path"]')
  if (inp) {
    inp.focus()
    inp.setSelectionRange(inp.value.length, inp.value.length)
  }
}

function createNewFile(rawPath) {
  const path = rawPath.trim().replace(/^\/+|\/+$/g, '')
  if (!safePath(path))
    return 'Enter a valid file path (no leading/trailing slash or illegal characters).'
  if (Object.hasOwn(project.files, path))
    return 'A file already exists at that path.'
  if (getAllFolders().includes(path))
    return 'A folder already exists with that name.'
  if (Object.keys(project.files).some((p) => path.startsWith(p + '/'))) {
    return 'A parent segment conflicts with an existing file.'
  }

  ensureFolderPath(parentDir(path))
  project.files[path] = ''
  project.dirty = true
  closedFolders.delete(parentDir(path))
  syncMenuMainFileSelect()
  openFile(path)
  setStatus('Changes to compile', 'blue')
  return null
}

function createNewFolder(rawPath) {
  const path = rawPath.trim().replace(/^\/+|\/+$/g, '')
  if (!safePath(path)) return 'Enter a valid folder name.'
  if (
    Object.keys(project.files).some(
      (p) => p === path || path.startsWith(p + '/'),
    )
  ) {
    return 'Path conflicts with an existing file.'
  }
  if (getAllFolders().includes(path)) return 'That folder already exists.'

  ensureFolderPath(path)
  selectedFolder = path
  closedFolders.delete(parentDir(path))
  closedFolders.delete(path)
  renderTree()
  saveSoon()
  return null
}

function startInlineRename(path, type) {
  hideContextMenu()
  inlineRenameTarget = { path, type }
  renderTree()
}

function commitInlineRename(newNameRaw) {
  if (!inlineRenameTarget) return
  const { path, type } = inlineRenameTarget
  inlineRenameTarget = null

  const newName = newNameRaw.trim()
  const oldBase = baseName(path)
  if (!newName || newName === oldBase) {
    renderTree()
    return
  }
  if (!safeSegment(newName)) {
    setStatus('Invalid name: avoid slashes or special characters', 'red')
    renderTree()
    return
  }

  const dir = parentDir(path)
  const targetPath = dir ? `${dir}/${newName}` : newName
  const err = moveNode(path, targetPath, type)
  if (err) {
    setStatus(err, 'red')
    renderTree()
  }
}

function moveNode(oldPath, newPath, type) {
  if (oldPath === newPath) return null
  if (!safePath(newPath)) return 'Invalid destination path.'

  if (type === 'file') {
    if (Object.hasOwn(project.files, newPath))
      return 'A file already exists at the destination.'
    if (getAllFolders().includes(newPath))
      return 'A folder already exists with that name.'
    if (Object.keys(project.files).some((p) => newPath.startsWith(p + '/')))
      return 'Destination conflicts with an existing file.'

    project.files[newPath] = project.files[oldPath]
    delete project.files[oldPath]
    ensureFolderPath(parentDir(newPath))
    editor.renamePath(oldPath, newPath)

    if (project.active === oldPath) project.active = newPath
    if (project.mainFile === oldPath) project.mainFile = newPath
    project.tabs = project.tabs.map((t) => (t === oldPath ? newPath : t))
    project.dirty = true

    syncMenuMainFileSelect()
    openFile(project.active)
    setStatus(`Moved to ${newPath}`, 'blue')
    return null
  }

  if (newPath.startsWith(oldPath + '/')) {
    return 'Cannot move a folder inside itself.'
  }
  if (Object.hasOwn(project.files, newPath)) {
    return 'A file already exists at that path.'
  }
  if (getAllFolders().includes(newPath)) {
    return 'A folder already exists at that destination.'
  }

  const updates = []
  for (const p of Object.keys(project.files)) {
    if (p.startsWith(oldPath + '/')) {
      updates.push([p, newPath + p.slice(oldPath.length)])
    }
  }
  for (const [, to] of updates) {
    if (Object.hasOwn(project.files, to)) {
      return `Conflict with existing file ${to}.`
    }
  }
  for (const [from, to] of updates) {
    project.files[to] = project.files[from]
    delete project.files[from]
    editor.renamePath(from, to)
    if (project.active === from) project.active = to
    if (project.mainFile === from) project.mainFile = to
    project.tabs = project.tabs.map((t) => (t === from ? to : t))
  }

  const nextFolders = new Set()
  for (const f of project.folders || []) {
    if (f === oldPath) nextFolders.add(newPath)
    else if (f.startsWith(oldPath + '/'))
      nextFolders.add(newPath + f.slice(oldPath.length))
    else nextFolders.add(f)
  }
  nextFolders.add(newPath)
  project.folders = [...nextFolders]
  ensureFolderPath(parentDir(newPath))

  if (selectedFolder === oldPath) selectedFolder = newPath
  else if (selectedFolder.startsWith(oldPath + '/')) {
    selectedFolder = newPath + selectedFolder.slice(oldPath.length)
  }

  project.dirty = true
  syncMenuMainFileSelect()
  openFile(project.active)
  setStatus(`Updated folder ${newPath}`, 'blue')
  return null
}

function duplicateFile(path) {
  if (!Object.hasOwn(project.files, path)) return
  const dir = parentDir(path)
  const name = baseName(path)
  const dot = name.lastIndexOf('.')
  const stem = dot > 0 ? name.slice(0, dot) : name
  const ext = dot > 0 ? name.slice(dot) : ''

  let n = 1
  let candidate
  do {
    const suffix = n === 1 ? '-copy' : `-copy-${n}`
    candidate = dir ? `${dir}/${stem}${suffix}${ext}` : `${stem}${suffix}${ext}`
    n++
  } while (Object.hasOwn(project.files, candidate))

  const val = project.files[path]
  project.files[candidate] =
    typeof val === 'string' ? val : new Uint8Array(val)
  project.dirty = true
  syncMenuMainFileSelect()
  openFile(candidate)
  setStatus(`Duplicated to ${candidate}`, 'blue')
}

function downloadSingleFile(path) {
  if (!Object.hasOwn(project.files, path)) return
  const val = project.files[path]
  const blob =
    typeof val === 'string'
      ? new Blob([val], { type: 'text/plain;charset=utf-8' })
      : new Blob([val], { type: 'application/octet-stream' })
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = baseName(path)
  a.click()
  setTimeout(() => URL.revokeObjectURL(url), 1000)
}

function openMoveModal(path, type) {
  const folders = getAllFolders().filter((f) => {
    if (type === 'folder') return f !== path && !f.startsWith(path + '/')
    return true
  })
  const currentDir = parentDir(path)
  openDialog(
    `Move ${type === 'folder' ? 'Folder' : 'File'}`,
    `<form id="move-node-form" class="form" data-path="${esc(path)}" data-type="${esc(type)}">
      <p style="margin:0;font-size:13px;color:#475569">Move <strong>${esc(path)}</strong> into:</p>
      <label>
        Destination folder
        <select name="dest">
          <option value="" ${currentDir === '' ? 'selected' : ''}>/ (Project root)</option>
          ${folders
            .map(
              (f) =>
                `<option value="${esc(f)}" ${currentDir === f ? 'selected' : ''}>/${esc(f)}</option>`,
            )
            .join('')}
        </select>
      </label>
      <div class="message"></div>
      <div class="form-actions">
        <button type="button" class="btn-ghost" data-act="close-dialog">Cancel</button>
        <button class="btn-green" type="submit">Move</button>
      </div>
    </form>`,
  )
}

function openDeleteConfirm(path, type) {
  const nestedFiles =
    type === 'folder'
      ? Object.keys(project.files).filter((p) => p.startsWith(path + '/'))
      : [path]

  if (
    nestedFiles.length >= Object.keys(project.files).length &&
    Object.keys(project.files).length > 0
  ) {
    openDialog(
      'Cannot delete last file',
      `<p style="margin:0 0 14px;font-size:13.5px">A project must keep at least one file. Create another file before deleting <strong>${esc(path)}</strong>.</p>
      <div class="form-actions"><button class="btn-green" data-act="close-dialog">OK</button></div>`,
    )
    return
  }

  const desc =
    type === 'folder'
      ? `Delete folder <strong>${esc(path)}</strong>${nestedFiles.length ? ` and its ${nestedFiles.length} ${nestedFiles.length === 1 ? 'file' : 'files'}` : ''}?`
      : `Delete file <strong>${esc(path)}</strong>?`

  openDialog(
    `Delete ${type === 'folder' ? 'Folder' : 'File'}`,
    `<p style="margin:0 0 16px;font-size:13.5px;color:#334155">${desc} This action cannot be undone.</p>
    <div class="form-actions">
      <button class="btn-ghost" data-act="close-dialog">Cancel</button>
      <button class="btn-danger" id="confirm-delete-btn" data-del-path="${esc(path)}" data-del-type="${esc(type)}">Delete</button>
    </div>`,
  )
}

function performDelete(path, type) {
  if (type === 'file') {
    delete project.files[path]
    editor.removePath(path)
    project.tabs = project.tabs.filter((t) => t !== path)
  } else {
    for (const p of Object.keys(project.files)) {
      if (p.startsWith(path + '/')) {
        delete project.files[p]
        editor.removePath(p)
        project.tabs = project.tabs.filter((t) => t !== p)
      }
    }
    project.folders = (project.folders || []).filter(
      (f) => f !== path && !f.startsWith(path + '/'),
    )
    if (selectedFolder === path || selectedFolder.startsWith(path + '/')) {
      selectedFolder = parentDir(path)
    }
  }

  const remaining = Object.keys(project.files)
  if (!Object.hasOwn(project.files, project.mainFile)) {
    project.mainFile =
      remaining.find((p) => p.endsWith('.tex')) || remaining[0] || ''
  }
  if (!Object.hasOwn(project.files, project.active)) {
    project.active = project.mainFile || remaining[0] || ''
  }

  project.dirty = true
  syncMenuMainFileSelect()
  if (project.active) openFile(project.active)
  else {
    renderTree()
    renderOutline()
    saveSoon()
  }
  setStatus(`Deleted ${path}`, 'blue')
  closeDialog()
}

function setMainDocument(path) {
  if (!Object.hasOwn(project.files, path)) return
  project.mainFile = path
  project.dirty = true
  syncMenuMainFileSelect()
  renderTree()
  renderOutline()
  saveSoon()
  setStatus(`Main document set to ${path}`, 'blue')
}

// =========================================================
// UPLOAD MODAL + DIRECT DROP + ZIP EXTRACTION
// =========================================================
function openUploadModal(dir = selectedFolder) {
  uploadTargetFolder = dir || ''
  const folders = getAllFolders()
  openDialog(
    'Upload Files',
    `<div class="form">
      <label>
        Upload destination
        <select id="upload-dest">
          <option value="" ${uploadTargetFolder === '' ? 'selected' : ''}>/ (Project root)</option>
          ${folders
            .map(
              (f) =>
                `<option value="${esc(f)}" ${uploadTargetFolder === f ? 'selected' : ''}>/${esc(f)}</option>`,
            )
            .join('')}
        </select>
      </label>
      <div id="upload-dropzone" class="dropzone" tabindex="0" role="button">
        ${icon('fileup', 28)}
        <p><strong>Drag &amp; drop files here</strong> or click to browse</p>
        <small>Supports .tex, .bib, .sty, .cls, images (.png, .jpg, .svg), .pdf, fonts, or .zip archives</small>
      </div>
      <label class="checkbox-row">
        <input type="checkbox" id="upload-overwrite" checked />
        <span>Overwrite existing files with the same name</span>
      </label>
      <label class="checkbox-row">
        <input type="checkbox" id="upload-unzip" checked />
        <span>Extract .zip archives into destination folder</span>
      </label>
      <div class="message" id="upload-msg"></div>
    </div>`,
  )

  const dz = $('upload-dropzone')
  const destSel = $('upload-dest')
  destSel.addEventListener('change', () => {
    uploadTargetFolder = destSel.value
  })
  dz.addEventListener('click', () => $('upload-input').click())
  dz.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault()
      $('upload-input').click()
    }
  })
  dz.addEventListener('dragover', (e) => {
    e.preventDefault()
    dz.classList.add('drag-over')
  })
  dz.addEventListener('dragleave', () => dz.classList.remove('drag-over'))
  dz.addEventListener('drop', async (e) => {
    e.preventDefault()
    dz.classList.remove('drag-over')
    const files = [...(e.dataTransfer?.files || [])]
    if (files.length) {
      await handleUploadedFiles(
        files,
        destSel.value,
        $('upload-overwrite').checked,
        $('upload-unzip').checked,
      )
    }
  })
}

async function extractZipEntries(uint8) {
  const { unzipSync, strFromU8 } = await import('fflate')
  const raw = unzipSync(uint8)
  const paths = Object.keys(raw).filter(
    (p) =>
      !p.startsWith('__MACOSX/') &&
      !p.endsWith('/.DS_Store') &&
      p !== '.DS_Store',
  )
  let stripPrefix = ''
  const topDirs = new Set(paths.map((p) => p.split('/')[0]))
  if (topDirs.size === 1 && paths.every((p) => p.includes('/'))) {
    stripPrefix = [...topDirs][0] + '/'
  }

  const files = {}
  const folders = []
  for (const orig of paths) {
    const rel = stripPrefix ? orig.slice(stripPrefix.length) : orig
    if (!rel) continue
    if (rel.endsWith('/')) {
      const dir = rel.replace(/\/+$/, '')
      if (safePath(dir)) folders.push(dir)
      continue
    }
    if (!safePath(rel)) continue
    const bytes = raw[orig]
    files[rel] = isTextFilename(rel) ? strFromU8(bytes) : bytes
  }
  return { files, folders }
}

async function handleUploadedFiles(
  fileList,
  targetDir = '',
  overwrite = true,
  extractZip = true,
) {
  const p = project
  let importedCount = 0
  let firstImported = null
  const prefix = targetDir ? targetDir + '/' : ''

  try {
    for (const f of fileList) {
      if (extractZip && f.name.toLowerCase().endsWith('.zip')) {
        const buf = new Uint8Array(await f.arrayBuffer())
        const { files: zipFiles, folders: zipFolders } =
          await extractZipEntries(buf)
        for (const zf of zipFolders) ensureFolderPath(prefix + zf)
        for (const [relPath, val] of Object.entries(zipFiles)) {
          const full = prefix + relPath
          if (!safePath(full)) continue
          if (!overwrite && Object.hasOwn(p.files, full)) continue
          ensureFolderPath(parentDir(full))
          p.files[full] = val
          editor.removePath(full)
          importedCount++
          if (!firstImported) firstImported = full
        }
        continue
      }

      const full = prefix + f.name
      if (!safePath(full)) throw new Error('Invalid file name: ' + f.name)
      if (!overwrite && Object.hasOwn(p.files, full)) {
        throw new Error('File already exists: ' + full)
      }
      if (getAllFolders().includes(full)) {
        throw new Error('A folder already exists with name: ' + full)
      }

      ensureFolderPath(parentDir(full))
      p.files[full] = isTextFilename(f.name)
        ? await f.text()
        : new Uint8Array(await f.arrayBuffer())
      editor.removePath(full)
      importedCount++
      if (!firstImported) firstImported = full
    }

    if (importedCount > 0) {
      p.dirty = true
      syncMenuMainFileSelect()
      if (p === project) {
        if (firstImported) openFile(firstImported)
        else renderTree()
        setStatus(
          `Uploaded ${importedCount} ${importedCount === 1 ? 'file' : 'files'}`,
          'blue',
        )
      }
      closeDialog()
      saveSoon()
    }
  } catch (err) {
    const msgEl = $('upload-msg')
    if (msgEl) msgEl.textContent = err.message
    else openDialog('Upload error', `<p>${esc(err.message)}</p>`)
  }
}

// =========================================================
// CONTEXT MENU
// =========================================================
function showContextMenu(x, y, items) {
  const menu = $('context-menu')
  menu.innerHTML = items
    .map((item) => {
      if (item === 'sep') return '<div class="ctx-sep"></div>'
      return `<button class="ctx-item ${item.danger ? 'danger' : ''}" role="menuitem" data-ctx="${esc(item.id)}">${icon(item.icon, 14)}<span>${esc(item.label)}</span></button>`
    })
    .join('')

  menu._handlers = new Map(
    items.filter((i) => i !== 'sep').map((i) => [i.id, i.action]),
  )
  menu.hidden = false

  const rect = menu.getBoundingClientRect()
  const left = Math.min(x, window.innerWidth - rect.width - 8)
  const top = Math.min(y, window.innerHeight - rect.height - 8)
  menu.style.left = Math.max(8, left) + 'px'
  menu.style.top = Math.max(8, top) + 'px'
}

function hideContextMenu() {
  const menu = $('context-menu')
  if (menu) menu.hidden = true
}

function openNodeContextMenu(path, type, x, y) {
  if (type === 'folder') {
    showContextMenu(x, y, [
      { id: 'nf', icon: 'newfile', label: 'New file here', action: () => openNewFileModal(path) },
      { id: 'nd', icon: 'newfolder', label: 'New folder here', action: () => openNewFolderModal(path) },
      { id: 'up', icon: 'upload', label: 'Upload to folder', action: () => openUploadModal(path) },
      'sep',
      { id: 'rn', icon: 'rename', label: 'Rename', action: () => startInlineRename(path, 'folder') },
      { id: 'mv', icon: 'move', label: 'Move to…', action: () => openMoveModal(path, 'folder') },
      'sep',
      { id: 'dl', icon: 'trash', label: 'Delete folder', danger: true, action: () => openDeleteConfirm(path, 'folder') },
    ])
    return
  }

  const items = [
    { id: 'op', icon: 'code', label: 'Open', action: () => openFile(path) },
  ]
  if (path.endsWith('.tex') && project.mainFile !== path) {
    items.push({
      id: 'main',
      icon: 'star',
      label: 'Set as main document',
      action: () => setMainDocument(path),
    })
  }
  items.push(
    'sep',
    { id: 'rn', icon: 'rename', label: 'Rename', action: () => startInlineRename(path, 'file') },
    { id: 'dp', icon: 'copy', label: 'Duplicate', action: () => duplicateFile(path) },
    { id: 'mv', icon: 'move', label: 'Move to…', action: () => openMoveModal(path, 'file') },
    { id: 'dw', icon: 'download', label: 'Download', action: () => downloadSingleFile(path) },
    'sep',
    { id: 'dl', icon: 'trash', label: 'Delete', danger: true, action: () => openDeleteConfirm(path, 'file') },
  )
  showContextMenu(x, y, items)
}

function openRootContextMenu(x, y) {
  showContextMenu(x, y, [
    { id: 'nf', icon: 'newfile', label: 'New file', action: () => openNewFileModal('') },
    { id: 'nd', icon: 'newfolder', label: 'New folder', action: () => openNewFolderModal('') },
    { id: 'up', icon: 'upload', label: 'Upload files', action: () => openUploadModal('') },
    'sep',
    {
      id: 'ex',
      icon: 'folderopen',
      label: 'Expand all folders',
      action: () => {
        closedFolders.clear()
        renderTree()
      },
    },
    {
      id: 'cl',
      icon: 'folder',
      label: 'Collapse all folders',
      action: () => {
        closedFolders = new Set(getAllFolders())
        renderTree()
      },
    },
  ])
}

// =========================================================
// COMPILE ENGINE + CMD+S / CTRL+S + OVERLEAF LOGS PANEL
// =========================================================
function updateLogBadges() {
  const errBadge = $('err-badge')
  const warnBadge = $('warn-badge')
  errBadge.textContent = String(parsedLog.errors)
  errBadge.hidden = parsedLog.errors === 0
  warnBadge.textContent = String(parsedLog.warnings)
  warnBadge.hidden = parsedLog.warnings === 0

  const errBar = $('pdf-error-bar')
  if (errBar) {
    const showBar = !showingLogs && parsedLog.errors > 0 && Boolean(project?.pdf)
    errBar.hidden = !showBar
    if (showBar) {
      $('pdf-error-bar-text').innerHTML = `${icon('error', 14)}<span>PDF rendered with <strong>${parsedLog.errors} ${parsedLog.errors === 1 ? 'error' : 'errors'}</strong>${parsedLog.warnings ? ` and ${parsedLog.warnings} ${parsedLog.warnings === 1 ? 'warning' : 'warnings'}` : ''}</span>`
    }
  }
}

function renderLogsPanel() {
  const summary = $('logs-summary')
  const cards = $('logs-cards')
  const raw = $('logs-raw')

  const totalCount = parsedLog.errors + parsedLog.warnings
  if (totalCount === 0) {
    summary.innerHTML = `<span class="summary-pill ok">${icon('checkcircle', 13)} No errors or warnings</span>`
  } else {
    summary.innerHTML = `<button class="summary-pill filter-pill ${logFilter === 'all' ? 'selected' : ''}" data-log-filter="all">All (${totalCount})</button>
      <button class="summary-pill err filter-pill ${logFilter === 'error' ? 'selected' : ''}" data-log-filter="error">${icon('error', 13)} ${parsedLog.errors} ${parsedLog.errors === 1 ? 'error' : 'errors'}</button>
      <button class="summary-pill warn filter-pill ${logFilter === 'warning' ? 'selected' : ''}" data-log-filter="warning">${icon('warning', 13)} ${parsedLog.warnings} ${parsedLog.warnings === 1 ? 'warning' : 'warnings'}</button>`
  }

  const visibleItems = parsedLog.items
    .map((item, idx) => ({ item, idx }))
    .filter(({ item }) => logFilter === 'all' || item.type === logFilter)

  if (!visibleItems.length) {
    cards.innerHTML = `<div class="logs-clean">${icon('checkcircle', 18)}<span>${
      totalCount === 0
        ? 'Compiled cleanly with no errors or warnings. Click <strong>View raw logs</strong> to inspect full XeLaTeX output.'
        : `No ${logFilter === 'error' ? 'errors' : 'warnings'} in this compile.`
    }</span></div>`
  } else {
    cards.innerHTML = visibleItems
      .map(
        ({ item, idx }) => `<button class="log-card ${item.type}" data-log-item="${idx}">
          <div class="log-card-head">
            <span>${esc(item.message)}</span>
            <span class="log-card-loc">${esc(item.file)}${item.line ? `, line ${item.line}` : ''}</span>
          </div>
          <div class="log-card-body">${esc(item.detail)}</div>
        </button>`,
      )
      .join('')
  }

  raw.textContent = log
  cards.hidden = showingRawLogs
  raw.hidden = !showingRawLogs
  $('raw-logs-toggle').classList.toggle('active', showingRawLogs)
  $('raw-logs-toggle').textContent = showingRawLogs
    ? 'View errors & warnings'
    : 'View raw logs'
}

function setLogsOpen(open) {
  showingLogs = open
  $('logs-panel').hidden = !open
  $('paper-area').hidden = open
  $('logs-btn').classList.toggle('active', open)
  updateLogBadges()
  if (open) renderLogsPanel()
  else pdfAction('rerender')
}

async function compileProject(options = {}) {
  if (!project || currentView !== 'editor') return
  if (busy) {
    compileQueued = project.id
    return
  }
  busy = true
  compileQueued = false
  clearTimeout(autoCompileTimer)

  const compileBtn = $('compile')
  compileBtn.disabled = true
  compileBtn.classList.add('compiling')
  compileBtn.querySelector('.recompile-label').textContent = 'Compiling…'

  const banner = $('compile-banner')
  const bannerText = $('compile-banner-text')
  banner.hidden = false
  bannerText.textContent = `Compiling ${project.mainFile}…`

  const p = project
  const files = { ...p.files }
  const mainFile = p.mainFile || 'main.tex'
  setStatus(`Compiling ${mainFile}…`, 'amber')
  log = `Starting XeLaTeX on ${mainFile}…`
  const lines = [log]
  let needsSave = true

  function report(msg) {
    const s = String(msg)
    if (p === project) {
      setStatus(s, 'amber')
      bannerText.textContent = s
    }
    lines.push(s)
    log = lines.slice(-200).join('\n')
    if (showingLogs && showingRawLogs) $('logs-raw').textContent = log
  }

  try {
    const key = await buildKey(files, mainFile, data.fastDraft, data.stopOnFirstError)
    if (!options.fresh && key && p.pdf && p.compiledKey === key) {
      needsSave = p.dirty
      p.dirty = p.mainFile !== mainFile || Object.keys(p.files).length !== Object.keys(files).length ||
        Object.keys(files).some(path => p.files[path] !== files[path])
      if (p === project) {
        log = p.log
        setStatus(p.dirty ? 'Changes to compile' : 'PDF up to date', p.dirty ? 'blue' : 'green')
      }
      return
    }
    const r = await compile(files, report, mainFile, {
      ...options,
      projectId: p.id,
      fastDraft: Boolean(data?.fastDraft),
      stopOnFirstError: Boolean(data?.stopOnFirstError),
    })
    p.log = String(r.log || r.error || lines.join('\n'))
    if (p === project) parsedLog = parseLatexLog(p.log, files, mainFile, r.collectedErrors || [])

    if (!r.success || !r.pdf) {
      p.compiledKey = null
      if (p === project) {
        log = p.log
        updateLogBadges()
        setStatus(
          parsedLog.errors
            ? `Failed (${parsedLog.errors} ${parsedLog.errors === 1 ? 'error' : 'errors'})`
            : 'Compilation failed',
          'red',
        )
        setLogsOpen(true)
      }
      return
    }

    p.pdf = r.pdf
    p.compiledKey = r.hasErrors ? null : key
    p.dirty =
      p.mainFile !== mainFile ||
      Object.keys(files).length !== Object.keys(p.files).length ||
      Object.keys(files).some((path) => p.files[path] !== files[path])

    if (p === project) {
      log = p.log
      logFilter = 'all'
      setLogsOpen(false)
      await showPdf(p.pdf, true)
      updateLogBadges()
      const secs = r.elapsedMs ? ` (${(r.elapsedMs / 1000).toFixed(1)}s)` : ''
      if (parsedLog.errors > 0) {
        setStatus(
          `Compiled with ${parsedLog.errors} ${parsedLog.errors === 1 ? 'error' : 'errors'}${secs}`,
          'red',
        )
      } else if (parsedLog.warnings > 0) {
        setStatus(
          `Compiled with ${parsedLog.warnings} ${parsedLog.warnings === 1 ? 'warning' : 'warnings'}${secs}`,
          'amber',
        )
      } else {
        setStatus(
          p.dirty ? 'Changes to compile' : `Compiled successfully${secs}`,
          'green',
        )
      }
      if (window.innerWidth <= 720) setMobileTab('pdf')
    }
  } catch (e) {
    p.compiledKey = null
    p.log = lines.join('\n') + '\n! ' + e.message
    if (p === project) {
      log = p.log
      parsedLog = parseLatexLog(log, p.files, mainFile)
      updateLogBadges()
      setStatus('Compilation failed', 'red')
      setLogsOpen(true)
    }
  } finally {
    banner.hidden = true
    if (needsSave) await saveSoon()
    busy = false
    compileBtn.disabled = false
    compileBtn.classList.remove('compiling')
    compileBtn.querySelector('.recompile-label').textContent = 'Recompile'

    if (compileQueued) {
      const queuedProject = compileQueued
      compileQueued = false
      if (project?.id === queuedProject) compileProject()
    }
  }
}

function saveAndCompile() {
  if (!project || currentView !== 'editor') return
  if (typingSaveTimer) saveSoon()
  if (busy) {
    compileQueued = project.id
    setStatus('Compile queued…', 'amber')
    return
  }
  compileProject()
}

function scheduleAutoCompile() {
  if (!data?.autoCompile) return
  clearTimeout(autoCompileTimer)
  autoCompileTimer = setTimeout(() => {
    if (project?.dirty && currentView === 'editor') compileProject()
  }, 1500)
}

// =========================================================
// EXPORT PROJECT ZIP (ROOT-ABSOLUTE FONT PATHS FOR VERCEL)
// =========================================================
async function exportProject(p) {
  try {
    const { zipSync, strToU8 } = await import('fflate')
    const files = Object.fromEntries(
      Object.entries(p.files).map(([path, value]) => [
        path,
        typeof value === 'string' ? strToU8(value) : value,
      ]),
    )
    for (const [filename,license,pattern] of [
      ['NotoSerifBengali.ttf','NotoSerifBengali-LICENSE.txt',/NotoSerifBengali/i],
      ['kalpurush.ttf','Kalpurush-LICENSE.txt',/kalpurush/i],
    ]) {
      if (files[filename] || !Object.values(p.files).some(v => typeof v==='string' && pattern.test(v))) continue
      const [font,notice] = await Promise.all([fetch('/fonts/'+filename),fetch('/fonts/'+license)])
      if(!font.ok || !notice.ok) throw Error('Could not export '+filename)
      files[filename]=new Uint8Array(await font.arrayBuffer())
      files[license]=strToU8(await notice.text())
    }
    const url = URL.createObjectURL(
      new Blob([zipSync(files)], { type: 'application/zip' }),
    )
    const link = document.createElement('a')
    link.href = url
    link.download = p.name + '.zip'
    link.click()
    setTimeout(() => URL.revokeObjectURL(url), 1000)
  } catch (e) {
    openDialog('Export project', `<p>${esc(e.message)}</p>`)
  }
}

// =========================================================
// PROJECT SWITCHING & MENU / SETTINGS SYNC
// =========================================================
function syncMenuMainFileSelect() {
  const sel = $('menu-main-file')
  if (!sel || !project) return
  const texFiles = Object.keys(project.files)
    .filter((p) => p.endsWith('.tex'))
    .sort((a, b) => a.localeCompare(b))
  const list = texFiles.length ? texFiles : Object.keys(project.files)
  sel.innerHTML = list
    .map(
      (f) =>
        `<option value="${esc(f)}" ${f === project.mainFile ? 'selected' : ''}>${esc(f)}</option>`,
    )
    .join('')
}

function syncSettingsUI() {
  if (!data) return
  $('menu-autocompile').value = data.autoCompile ? 'on' : 'off'
  $('popover-autocompile').checked = !!data.autoCompile
  if ($('popover-fastdraft')) {
    $('popover-fastdraft').checked = !!data.fastDraft
  }
  if ($('popover-stoponerror')) {
    $('popover-stoponerror').checked = !!data.stopOnFirstError
  }
  $('auto-pill').hidden = !data.autoCompile
  $('menu-theme').value = data.theme
  $('menu-font-size').value = String(data.fontSize)
  $('menu-numbers').value = data.numbers ? 'on' : 'off'
  $('menu-wrap').value = data.wordWrap ? 'on' : 'off'
  $('menu-brackets').value = data.autoCloseBrackets ? 'on' : 'off'

  document.body.classList.toggle('theme-dark', data.theme === 'dark')
  $('editor').style.fontSize = data.fontSize + 'px'
  document.documentElement.style.setProperty(
    '--sidebar-width',
    (data.sidebarWidth || 236) + 'px',
  )
  applyEditorRatio(data.editorRatio || 0.5)
}

function setProject(p) {
  project = p
  data.active = p.id
  // Eagerly pre-warm XeLaTeX & dvipdfm WASM workers + prefetch uncached packages in background
  warmCompiler()
  editor.reset()
  closedFolders.clear()
  inlineRenameTarget = null
  filterQuery = ''
  if ($('file-filter')) $('file-filter').value = ''
  $('file-filter-wrap').hidden = true

  $('title').textContent = p.name
  document.title = p.name + ' — OpenTeX'
  syncMenuMainFileSelect()
  setLogsOpen(false)

  log =
    p.log ||
    `Compiler ready. Click Recompile or press ${shortcutCompile}.`
  parsedLog = parseLatexLog(p.log || '', p.files, p.mainFile)
  updateLogBadges()

  openFile(p.active || p.mainFile || Object.keys(p.files)[0], false)
  showPdf(p.pdf).catch((e) => setStatus(e.message, 'red'))
  setStatus(p.dirty ? 'Changes to compile' : 'Ready', p.dirty ? 'blue' : 'green')
  closeDialog()
  closeMenu()
  renderAccountUI()
}

function openMenu() {
  syncMenuMainFileSelect()
  $('menu-drawer').hidden = false
  $('menu-backdrop').hidden = false
}

function closeMenu() {
  $('menu-drawer').hidden = true
  $('menu-backdrop').hidden = true
}

function toggleCompilePopover(force) {
  const pop = $('compile-popover')
  const show = force !== undefined ? force : pop.hidden
  pop.hidden = !show
  $('compile-menu-btn').setAttribute('aria-expanded', String(show))
}

// =========================================================
// LAYOUT & DRAGGABLE SPLITTERS
// =========================================================
function setLayout(mode) {
  layoutMode = mode
  document.body.classList.remove('layout-editor', 'layout-pdf')
  if (mode === 'editor') document.body.classList.add('layout-editor')
  if (mode === 'pdf') document.body.classList.add('layout-pdf')
  document.querySelectorAll('.layout-btn').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.act === 'layout-' + mode)
  })
  if (mode !== 'editor' && !showingLogs) {
    setTimeout(() => pdfAction('rerender'), 40)
  }
}

function setMobileTab(tab) {
  document.body.classList.remove('mobile-files', 'mobile-pdf')
  if (tab === 'files') document.body.classList.add('mobile-files')
  if (tab === 'pdf') document.body.classList.add('mobile-pdf')
  document.querySelectorAll('.mobile-views button').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.act === 'mobile-' + tab)
  })
  if (tab === 'pdf' && !showingLogs) setTimeout(() => pdfAction('rerender'), 50)
}

function applyEditorRatio(ratio) {
  const clamped = Math.max(0.2, Math.min(0.8, ratio))
  $('editor-pane').style.flex = `1 1 ${clamped * 100}%`
  $('preview-pane').style.flex = `1 1 ${(1 - clamped) * 100}%`
}

function initSplitters() {
  const splitLeft = $('split-left')
  splitLeft.addEventListener('pointerdown', (e) => {
    if (e.target.closest('button')) return
    if (document.body.classList.contains('sidebar-collapsed')) {
      document.body.classList.remove('sidebar-collapsed')
      return
    }
    e.preventDefault()
    splitLeft.classList.add('dragging')
    const startX = e.clientX
    const startW = $('sidebar').getBoundingClientRect().width

    const onMove = (ev) => {
      const next = Math.max(165, Math.min(440, startW + (ev.clientX - startX)))
      data.sidebarWidth = Math.round(next)
      document.documentElement.style.setProperty('--sidebar-width', next + 'px')
    }
    const onUp = () => {
      splitLeft.classList.remove('dragging')
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', onUp)
      saveSoon()
    }
    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', onUp)
  })

  const splitRight = $('split-right')
  splitRight.addEventListener('pointerdown', (e) => {
    if (e.target.closest('button')) return
    e.preventDefault()
    splitRight.classList.add('dragging')
    const edRect = $('editor-pane').getBoundingClientRect()
    const prRect = $('preview-pane').getBoundingClientRect()
    const totalW = edRect.width + prRect.width
    const startX = e.clientX
    const startEdW = edRect.width

    const onMove = (ev) => {
      if (totalW <= 0) return
      const ratio = (startEdW + (ev.clientX - startX)) / totalW
      data.editorRatio = Math.max(0.2, Math.min(0.8, ratio))
      applyEditorRatio(data.editorRatio)
    }
    const onUp = () => {
      splitRight.classList.remove('dragging')
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', onUp)
      saveSoon()
      if (!showingLogs) pdfAction('rerender')
    }
    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', onUp)
  })
}

// =========================================================
// INLINE PROJECT RENAME (EDITOR TOP NAVBAR)
// =========================================================
function startProjectRename() {
  const btn = $('project-name-btn')
  const inp = $('project-name-input')
  btn.hidden = true
  inp.hidden = false
  inp.value = project.name
  inp.focus()
  inp.select()
}

function finishProjectRename(commit) {
  const btn = $('project-name-btn')
  const inp = $('project-name-input')
  if (inp.hidden) return
  const next = inp.value.trim()
  inp.hidden = true
  btn.hidden = false
  if (commit && next && next !== project.name) {
    project.name = next
    $('title').textContent = next
    document.title = next + ' — OpenTeX'
    saveSoon()
  }
}

// =========================================================
// EDITOR FORMATTING HELPERS
// =========================================================
function findFirstAssetForFigure() {
  return (
    Object.keys(project.files).find((p) =>
      /\.(png|jpe?g|pdf|eps|svg)$/i.test(p),
    ) || 'figure.png'
  )
}

function findFirstBibKey() {
  for (const [path, val] of Object.entries(project.files)) {
    if (path.endsWith('.bib') && typeof val === 'string') {
      const m = val.match(/@\w+\{([^,\s]+)/)
      if (m) return m[1]
    }
  }
  return 'key'
}

// =========================================================
// ACTION DISPATCHER
// =========================================================
function handleAction(act, triggerEl) {
  if (['prev', 'next', 'fit', 'plus', 'minus', 'download'].includes(act)) {
    if (project) pdfAction(act, project.name)
    if (act === 'download') closeMenu()
    return
  }

  switch (act) {
    case 'go-home':
      goHome(true)
      break
    case 'toggle-dash-sidebar':
      document.body.classList.toggle('dash-sidebar-open')
      break
    case 'toggle-new-project-menu':
      toggleNewProjectMenu()
      break
    case 'dash-templates':
      openTemplatesGallery()
      break
    case 'dash-new-tag':
      openNewTagModal()
      break
    case 'dismiss-sync-banner':
      bannerDismissed = true
      renderAccountUI()
      break
    case 'google-signin':
      handleGoogleSignIn('select_account')
      break
    case 'account-menu':
      openAccountMenu(triggerEl)
      break
    case 'copy-origin':
      navigator.clipboard?.writeText(window.location.origin)
      if (triggerEl) triggerEl.innerHTML = `${icon('check', 13)} Copied`
      break
    case 'clear-client-id':
      setRuntimeGoogleClientId('')
      openGoogleSetupModal('Client ID cleared.')
      break
    case 'empty-trash': {
      const trashed = data.projects.filter((p) => p.trashed)
      if (!trashed.length) return
      if (
        confirm(
          `Permanently delete ${trashed.length} ${trashed.length === 1 ? 'project' : 'projects'} in Trash? This cannot be undone.`,
        )
      ) {
        trashed.forEach((p) => permanentlyDeleteProject(p.id))
        dashSelected.clear()
        saveSoon()
        renderDashboard()
      }
      break
    }
    case 'compile':
      toggleCompilePopover(false)
      saveAndCompile()
      break
    case 'compile-fresh':
      toggleCompilePopover(false)
      saveSoon()
      compileProject({ fresh: true })
      break
    case 'compile-menu':
      toggleCompilePopover()
      break
    case 'toggle-logs':
      logFilter = 'all'
      setLogsOpen(!showingLogs)
      break
    case 'open-logs-errors':
      logFilter = 'error'
      showingRawLogs = false
      setLogsOpen(true)
      break
    case 'close-logs':
      setLogsOpen(false)
      break
    case 'toggle-raw-logs':
      showingRawLogs = !showingRawLogs
      renderLogsPanel()
      break
    case 'copy-log':
      navigator.clipboard?.writeText(log).then(() => {
        setStatus('Log copied to clipboard', 'green')
      })
      break
    case 'download-log': {
      const url = URL.createObjectURL(
        new Blob([log], { type: 'text/plain;charset=utf-8' }),
      )
      const a = document.createElement('a')
      a.href = url
      a.download = project.name + '.log'
      a.click()
      setTimeout(() => URL.revokeObjectURL(url), 1000)
      break
    }
    case 'menu':
      openMenu()
      break
    case 'close-menu':
      closeMenu()
      break
    case 'close-dialog':
      closeDialog()
      break
    case 'copy-project': {
      closeMenu()
      const copy = duplicateProject(project)
      openProjectInEditor(copy, true)
      saveSoon()
      setStatus('Project duplicated', 'green')
      break
    }
    case 'import-zip-project':
      toggleNewProjectMenu(false)
      $('upload-zip-input').click()
      break
    case 'export':
      closeMenu()
      if (project) exportProject(project)
      break
    case 'rename-project-inline':
      startProjectRename()
      break
    case 'new-file':
      openNewFileModal(selectedFolder)
      break
    case 'new-folder':
      openNewFolderModal(selectedFolder)
      break
    case 'upload-modal':
      openUploadModal(selectedFolder)
      break
    case 'toggle-filter': {
      const wrap = $('file-filter-wrap')
      wrap.hidden = !wrap.hidden
      if (!wrap.hidden) $('file-filter').focus()
      else {
        filterQuery = ''
        $('file-filter').value = ''
        renderTree()
      }
      break
    }
    case 'toggle-sidebar':
      document.body.classList.toggle('sidebar-collapsed')
      if (!showingLogs) setTimeout(() => pdfAction('rerender'), 40)
      break
    case 'toggle-outline': {
      const panel = $('outline-panel')
      const collapsed = panel.classList.toggle('collapsed')
      panel
        .querySelector('.outline-header')
        .setAttribute('aria-expanded', String(!collapsed))
      break
    }
    case 'layout-editor':
      setLayout('editor')
      break
    case 'layout-split':
      setLayout('split')
      break
    case 'layout-pdf':
      setLayout('pdf')
      break
    case 'collapse-editor':
      setLayout(layoutMode === 'pdf' ? 'split' : 'pdf')
      break
    case 'collapse-pdf':
      setLayout(layoutMode === 'editor' ? 'split' : 'editor')
      break
    case 'toggle-pdf-expand':
      setLayout(layoutMode === 'pdf' ? 'split' : 'pdf')
      break
    case 'mobile-files':
      setMobileTab('files')
      break
    case 'mobile-editor':
      setMobileTab('editor')
      break
    case 'mobile-pdf':
      setMobileTab('pdf')
      break
    case 'word-count':
      closeMenu()
      openWordCountDialog()
      break
    case 'keys':
      closeMenu()
      openDialog(
        'Keyboard Shortcuts',
        `<div class="shortcuts-grid">
          <div class="shortcut-row"><span>Save &amp; Recompile</span><kbd>${shortcutCompile}</kbd></div>
          <div class="shortcut-row"><span>Recompile (alternate)</span><kbd>${shortcutAlt}</kbd></div>
          <div class="shortcut-row"><span>Find &amp; Replace</span><kbd>${isMac ? '⌘F' : 'Ctrl+F'}</kbd></div>
          <div class="shortcut-row"><span>Bold (\\textbf)</span><kbd>${isMac ? '⌘B' : 'Ctrl+B'}</kbd></div>
          <div class="shortcut-row"><span>Italic (\\textit)</span><kbd>${isMac ? '⌘I' : 'Ctrl+I'}</kbd></div>
          <div class="shortcut-row"><span>Toggle Comment (%)</span><kbd>${isMac ? '⌘/' : 'Ctrl+/'}</kbd></div>
          <div class="shortcut-row"><span>Auto-format &amp; Fix LaTeX</span><kbd>Shift+Alt+F</kbd></div>
          <div class="shortcut-row"><span>Undo</span><kbd>${isMac ? '⌘Z' : 'Ctrl+Z'}</kbd></div>
          <div class="shortcut-row"><span>Redo</span><kbd>${isMac ? '⌘⇧Z' : 'Ctrl+Shift+Z'}</kbd></div>
          <div class="shortcut-row"><span>Rename selected file</span><kbd>F2</kbd></div>
        </div>`,
      )
      break
    case 'undo':
    case 'redo':
    case 'find':
      if (!$('editor').hidden) editor[act]()
      break
    case 'fmt-bold':
      editor.wrapSelection('\\textbf{', '}', 'bold text')
      break
    case 'fmt-italic':
      editor.wrapSelection('\\textit{', '}', 'italic text')
      break
    case 'fmt-math':
      editor.wrapSelection('$', '$', 'x^2 + y^2 = z^2')
      break
    case 'fmt-eq':
      editor.insertSnippet('\n\\begin{equation}\n  E = mc^2\n\\end{equation}\n')
      break
    case 'fmt-section':
      editor.wrapSelection('\\section{', '}', 'Section Title')
      break
    case 'fmt-ul':
      editor.insertSnippet(
        '\n\\begin{itemize}\n  \\item First item\n  \\item Second item\n\\end{itemize}\n',
      )
      break
    case 'fmt-ol':
      editor.insertSnippet(
        '\n\\begin{enumerate}\n  \\item First item\n  \\item Second item\n\\end{enumerate}\n',
      )
      break
    case 'fmt-figure': {
      const fig = findFirstAssetForFigure()
      editor.insertSnippet(
        `\n\\begin{figure}[h]\n  \\centering\n  \\includegraphics[width=0.8\\linewidth]{${fig}}\n  \\caption{Caption text.}\n  \\label{fig:example}\n\\end{figure}\n`,
      )
      break
    }
    case 'fmt-table':
      editor.insertSnippet(
        `\n\\begin{table}[h]\n  \\centering\n  \\caption{Table caption.}\n  \\begin{tabular}{lcc}\n    \\hline\n    Column 1 & Column 2 & Column 3 \\\\\n    \\hline\n    Value A & 1.0 & 2.0 \\\\\n    \\hline\n  \\end{tabular}\n\\end{table}\n`,
      )
      break
    case 'fmt-cite':
      editor.wrapSelection('\\cite{', '}', findFirstBibKey())
      break
    case 'fmt-comment':
      editor.toggleComment()
      break
    case 'format-fix':
      if (!$('editor').hidden) editor.formatAndFix()
      break
  }
}

// =========================================================
// EVENT LISTENERS
// =========================================================

// Global capture-phase shortcut handler: Cmd+S / Ctrl+S ALWAYS saves & compiles in editor!
window.addEventListener(
  'keydown',
  (e) => {
    if ((e.metaKey || e.ctrlKey) && !e.altKey) {
      const k = e.key.toLowerCase()
      if (k === 's' && currentView === 'editor' && project) {
        e.preventDefault()
        e.stopPropagation()
        saveAndCompile()
        return
      }
      if (e.key === 'Enter' && currentView === 'editor' && project) {
        e.preventDefault()
        e.stopPropagation()
        saveAndCompile()
        return
      }
    }
    if (e.key === 'Escape') {
      hideContextMenu()
      toggleCompilePopover(false)
      toggleNewProjectMenu(false)
      closeMenu()
      if (inlineRenameTarget) {
        inlineRenameTarget = null
        renderTree()
      }
    }
    if (
      e.key === 'F2' &&
      currentView === 'editor' &&
      project &&
      !$('dialog').open &&
      document.activeElement?.tagName !== 'INPUT' &&
      document.activeElement?.tagName !== 'TEXTAREA' &&
      !document.activeElement?.closest('#editor')
    ) {
      e.preventDefault()
      if (project.active) startInlineRename(project.active, 'file')
    }
  },
  true,
)

document.addEventListener('click', (event) => {
  if (!data) return

  if (!event.target.closest('#context-menu')) hideContextMenu()
  if (
    !event.target.closest('.recompile-group') &&
    !$('compile-popover').hidden
  ) {
    toggleCompilePopover(false)
  }
  if (
    !event.target.closest('.new-proj-wrap') &&
    !$('new-project-menu').hidden
  ) {
    toggleNewProjectMenu(false)
  }

  // Context menu item
  const ctxBtn = event.target.closest('[data-ctx]')
  if (ctxBtn) {
    const fn = $('context-menu')._handlers?.get(ctxBtn.dataset.ctx)
    hideContextMenu()
    fn?.()
    return
  }

  // Dashboard sidebar filters
  const dashNav = event.target.closest('[data-dash-filter]')
  if (dashNav) {
    dashFilter = dashNav.dataset.dashFilter
    dashSelected.clear()
    document.body.classList.remove('dash-sidebar-open')
    renderDashboard()
    return
  }

  // Delete tag from dashboard sidebar
  const delTag = event.target.closest('[data-del-tag]')
  if (delTag) {
    const tag = delTag.dataset.delTag
    data.tags = (data.tags || []).filter((t) => t !== tag)
    data.projects.forEach((p) => {
      if (p.tags) p.tags = p.tags.filter((t) => t !== tag)
    })
    if (dashFilter === 'tag:' + tag) dashFilter = 'all'
    saveSoon()
    renderDashboard()
    return
  }

  // Dashboard sort column
  const sortBtn = event.target.closest('[data-sort]')
  if (sortBtn) {
    const key = sortBtn.dataset.sort
    if (dashSortKey === key) dashSortDir = dashSortDir === 'asc' ? 'desc' : 'asc'
    else {
      dashSortKey = key
      dashSortDir = key === 'name' ? 'asc' : 'desc'
    }
    renderDashboard()
    return
  }

  // New project from template button (dropdown or Templates modal)
  const tplBtn = event.target.closest('[data-new-template]')
  if (tplBtn) {
    openCreateProjectModal(tplBtn.dataset.newTemplate)
    return
  }

  // Open project from Dashboard table
  const openProj = event.target.closest('[data-open-proj]')
  if (openProj) {
    const target = data.projects.find((p) => p.id === openProj.dataset.openProj)
    if (target) {
      if (target.trashed) {
        if (confirm(`Restore "${target.name}" from Trash and open it?`)) {
          target.trashed = false
          target.trashedAt = null
          saveSoon()
          openProjectInEditor(target, true)
        }
      } else {
        openProjectInEditor(target, true)
      }
    }
    return
  }

  // Dashboard per-row quick actions
  const renameProj = event.target.closest('[data-proj-rename]')
  if (renameProj) {
    openRenameProjectModal(renameProj.dataset.projRename)
    return
  }
  const copyProj = event.target.closest('[data-proj-copy]')
  if (copyProj) {
    const src = data.projects.find((p) => p.id === copyProj.dataset.projCopy)
    if (src) {
      duplicateProject(src)
      saveSoon()
      renderDashboard()
    }
    return
  }
  const zipProj = event.target.closest('[data-proj-zip]')
  if (zipProj) {
    const src = data.projects.find((p) => p.id === zipProj.dataset.projZip)
    if (src) exportProject(src)
    return
  }
  const tagProj = event.target.closest('[data-proj-tag]')
  if (tagProj) {
    openAssignTagsModal([tagProj.dataset.projTag])
    return
  }
  const archProj = event.target.closest('[data-proj-archive]')
  if (archProj) {
    const p = data.projects.find((x) => x.id === archProj.dataset.projArchive)
    if (p) {
      p.archived = !p.archived
      p.updatedAt = Date.now()
      saveSoon()
      renderDashboard()
    }
    return
  }
  const trashProj = event.target.closest('[data-proj-trash]')
  if (trashProj) {
    const p = data.projects.find((x) => x.id === trashProj.dataset.projTrash)
    if (p) {
      p.trashed = true
      p.trashedAt = Date.now()
      p.updatedAt = Date.now()
      dashSelected.delete(p.id)
      saveSoon()
      renderDashboard()
    }
    return
  }
  const restoreProj = event.target.closest('[data-proj-restore]')
  if (restoreProj) {
    const p = data.projects.find((x) => x.id === restoreProj.dataset.projRestore)
    if (p) {
      p.trashed = false
      p.trashedAt = null
      p.updatedAt = Date.now()
      dashSelected.delete(p.id)
      saveSoon()
      renderDashboard()
    }
    return
  }
  const destroyProj = event.target.closest('[data-proj-destroy]')
  if (destroyProj) {
    const p = data.projects.find((x) => x.id === destroyProj.dataset.projDestroy)
    if (p && confirm(`Permanently delete "${p.name}"? This cannot be undone.`)) {
      permanentlyDeleteProject(p.id)
      dashSelected.delete(p.id)
      saveSoon()
      renderDashboard()
    }
    return
  }

  // Dashboard bulk actions
  const bulkBtn = event.target.closest('[data-bulk]')
  if (bulkBtn) {
    const act = bulkBtn.dataset.bulk
    const ids = [...dashSelected]
    const targets = data.projects.filter((p) => ids.includes(p.id))
    if (act === 'archive') {
      const unarch = dashFilter === 'archived'
      targets.forEach((p) => {
        p.archived = !unarch
        p.updatedAt = Date.now()
      })
      dashSelected.clear()
      saveSoon()
      renderDashboard()
    } else if (act === 'trash') {
      targets.forEach((p) => {
        p.trashed = true
        p.trashedAt = Date.now()
        p.updatedAt = Date.now()
      })
      dashSelected.clear()
      saveSoon()
      renderDashboard()
    } else if (act === 'restore') {
      targets.forEach((p) => {
        p.trashed = false
        p.trashedAt = null
        p.updatedAt = Date.now()
      })
      dashSelected.clear()
      saveSoon()
      renderDashboard()
    } else if (act === 'destroy') {
      if (
        confirm(
          `Permanently delete ${targets.length} selected projects? This cannot be undone.`,
        )
      ) {
        ids.forEach((id) => permanentlyDeleteProject(id))
        dashSelected.clear()
        saveSoon()
        renderDashboard()
      }
    } else if (act === 'tag') {
      openAssignTagsModal(ids)
    } else if (act === 'zip') {
      targets.forEach((p) => exportProject(p))
    }
    return
  }

  // Editor File/folder three-dot menu button
  const moreBtn = event.target.closest('[data-more-path]')
  if (moreBtn) {
    event.stopPropagation()
    const rect = moreBtn.getBoundingClientRect()
    openNodeContextMenu(
      moreBtn.dataset.morePath,
      moreBtn.dataset.moreType,
      rect.right + 4,
      rect.top,
    )
    return
  }

  // Delete confirm button inside dialog
  const delBtn = event.target.closest('#confirm-delete-btn')
  if (delBtn) {
    performDelete(delBtn.dataset.delPath, delBtn.dataset.delType)
    return
  }

  // Asset viewer actions
  const copyInc = event.target.closest('[data-copy-include]')
  if (copyInc) {
    const snippet = `\\includegraphics[width=0.8\\linewidth]{${copyInc.dataset.copyInclude}}`
    navigator.clipboard?.writeText(snippet)
    setStatus('Copied \\includegraphics command', 'green')
    return
  }
  const renameAsset = event.target.closest('[data-rename-active]')
  if (renameAsset) {
    startInlineRename(renameAsset.dataset.renameActive, 'file')
    return
  }

  // Log filter pills (All / Errors / Warnings)
  const logFilterBtn = event.target.closest('[data-log-filter]')
  if (logFilterBtn) {
    logFilter = logFilterBtn.dataset.logFilter
    showingRawLogs = false
    renderLogsPanel()
    return
  }

  // Log card click -> jump to file & line!
  const logCard = event.target.closest('[data-log-item]')
  if (logCard) {
    const item = parsedLog.items[Number(logCard.dataset.logItem)]
    if (item && project && Object.hasOwn(project.files, item.file)) {
      openFile(item.file)
      if (item.line && typeof project.files[item.file] === 'string') {
        editor.jumpLine(item.line)
      }
      if (layoutMode === 'pdf') setLayout('split')
      if (window.innerWidth <= 720) setMobileTab('editor')
    }
    return
  }

  // Data-act button
  const actEl = event.target.closest('[data-act]')
  if (actEl) {
    handleAction(actEl.dataset.act, actEl)
    return
  }

  // File tree row click (file)
  const fileRow = event.target.closest('.file-row[data-file]')
  if (fileRow && !event.target.closest('.inline-rename-input')) {
    openFile(fileRow.dataset.file)
    if (layoutMode === 'pdf') setLayout('split')
    if (window.innerWidth <= 720) setMobileTab('editor')
    return
  }

  // File tree row click (folder)
  const folderRow = event.target.closest('.file-row[data-folder]')
  if (folderRow && !event.target.closest('.inline-rename-input')) {
    const fp = folderRow.dataset.folder
    selectedFolder = fp
    if (closedFolders.has(fp)) closedFolders.delete(fp)
    else closedFolders.add(fp)
    renderTree()
    return
  }

  // Outline click
  const secBtn = event.target.closest('[data-section]')
  if (secBtn) {
    const s = sections[Number(secBtn.dataset.section)]
    if (s) {
      openFile(s.path)
      editor.jump(s.index)
      if (layoutMode === 'pdf') setLayout('split')
      if (window.innerWidth <= 720) setMobileTab('editor')
    }
    return
  }

  if (event.target === $('dialog')) closeDialog()
})

// Dashboard search & checkboxes
$('dash-search').addEventListener('input', (e) => {
  dashSearch = e.target.value
  renderDashboard()
})

$('dash-select-all').addEventListener('change', (e) => {
  const items = getFilteredDashboardProjects()
  if (e.target.checked) items.forEach((p) => dashSelected.add(p.id))
  else dashSelected.clear()
  renderDashboard()
})

$('dash-tbody').addEventListener('change', (e) => {
  const cb = e.target.closest('.dash-row-check')
  if (!cb) return
  if (cb.checked) dashSelected.add(cb.dataset.checkId)
  else dashSelected.delete(cb.dataset.checkId)
  renderDashboard()
})

// Editor tree double-click & right-click
$('files').addEventListener('dblclick', (e) => {
  const row = e.target.closest('.file-row')
  if (!row || e.target.closest('button') || e.target.closest('input')) return
  if (row.dataset.file) startInlineRename(row.dataset.file, 'file')
  else if (row.dataset.folder) startInlineRename(row.dataset.folder, 'folder')
})

$('file-tree-wrap').addEventListener('contextmenu', (e) => {
  e.preventDefault()
  const row = e.target.closest('.file-row')
  if (row?.dataset.file) {
    openNodeContextMenu(row.dataset.file, 'file', e.clientX, e.clientY)
  } else if (row?.dataset.folder) {
    openNodeContextMenu(row.dataset.folder, 'folder', e.clientX, e.clientY)
  } else {
    openRootContextMenu(e.clientX, e.clientY)
  }
})

// Inline rename inputs
document.addEventListener('keydown', (e) => {
  if (e.target.id === 'inline-rename') {
    if (e.key === 'Enter') {
      e.preventDefault()
      commitInlineRename(e.target.value)
    } else if (e.key === 'Escape') {
      e.preventDefault()
      inlineRenameTarget = null
      renderTree()
    }
  } else if (e.target.id === 'project-name-input') {
    if (e.key === 'Enter') {
      e.preventDefault()
      finishProjectRename(true)
    } else if (e.key === 'Escape') {
      e.preventDefault()
      finishProjectRename(false)
    }
  }
})

document.addEventListener(
  'blur',
  (e) => {
    if (e.target.id === 'inline-rename') commitInlineRename(e.target.value)
    else if (e.target.id === 'project-name-input') finishProjectRename(true)
  },
  true,
)

// Drag-and-drop inside file tree + OS file drop upload
const treeWrap = $('file-tree-wrap')
const rootDrop = $('root-drop')
const dropOverlay = $('tree-drop-overlay')

treeWrap.addEventListener('dragstart', (e) => {
  const row = e.target.closest('.file-row')
  if (!row || inlineRenameTarget) {
    e.preventDefault()
    return
  }
  const path = row.dataset.file || row.dataset.folder
  const type = row.dataset.file ? 'file' : 'folder'
  draggingNode = { path, type }
  e.dataTransfer.effectAllowed = 'move'
  e.dataTransfer.setData('application/x-opentex-node', JSON.stringify(draggingNode))
  if (parentDir(path)) rootDrop.hidden = false
})

treeWrap.addEventListener('dragend', () => {
  draggingNode = null
  rootDrop.hidden = true
  rootDrop.classList.remove('drag-over')
  dropOverlay.hidden = true
  treeWrap.querySelectorAll('.drag-over').forEach((el) => el.classList.remove('drag-over'))
})

treeWrap.addEventListener('dragover', (e) => {
  const isExternalFiles =
    !draggingNode && e.dataTransfer?.types?.includes('Files')
  if (!draggingNode && !isExternalFiles) return
  e.preventDefault()
  e.dataTransfer.dropEffect = isExternalFiles ? 'copy' : 'move'

  if (isExternalFiles) dropOverlay.hidden = false
  treeWrap.querySelectorAll('.drag-over').forEach((el) => el.classList.remove('drag-over'))
  const folderRow = e.target.closest('.file-row[data-folder]')
  if (folderRow) folderRow.classList.add('drag-over')
  else if (e.target.closest('#root-drop')) rootDrop.classList.add('drag-over')
})

treeWrap.addEventListener('dragleave', (e) => {
  if (!treeWrap.contains(e.relatedTarget)) {
    dropOverlay.hidden = true
    treeWrap.querySelectorAll('.drag-over').forEach((el) => el.classList.remove('drag-over'))
  }
})

treeWrap.addEventListener('drop', async (e) => {
  e.preventDefault()
  dropOverlay.hidden = true
  rootDrop.hidden = true
  treeWrap.querySelectorAll('.drag-over').forEach((el) => el.classList.remove('drag-over'))

  const folderRow = e.target.closest('.file-row[data-folder]')
  const targetDir = e.target.closest('#root-drop')
    ? ''
    : folderRow
      ? folderRow.dataset.folder
      : ''

  if (draggingNode) {
    const { path, type } = draggingNode
    draggingNode = null
    const destPath = targetDir ? `${targetDir}/${baseName(path)}` : baseName(path)
    const err = moveNode(path, destPath, type)
    if (err) setStatus(err, 'red')
    return
  }

  const droppedFiles = [...(e.dataTransfer?.files || [])]
  if (droppedFiles.length) {
    await handleUploadedFiles(droppedFiles, targetDir, true, true)
  }
})

// Form submissions
document.addEventListener('submit', async (e) => {
  e.preventDefault()
  const form = e.target

  if (form.id === 'new-file-form') {
    const err = createNewFile(form.elements.path.value)
    if (err) form.querySelector('.message').textContent = err
    else closeDialog()
  } else if (form.id === 'new-folder-form') {
    const err = createNewFolder(form.elements.path.value)
    if (err) form.querySelector('.message').textContent = err
    else closeDialog()
  } else if (form.id === 'move-node-form') {
    const src = form.dataset.path
    const type = form.dataset.type
    const destDir = form.elements.dest.value
    const destPath = destDir ? `${destDir}/${baseName(src)}` : baseName(src)
    const err = moveNode(src, destPath, type)
    if (err) form.querySelector('.message').textContent = err
    else closeDialog()
  } else if (form.id === 'new-project-form') {
    const name = form.elements.name.value.trim()
    const template = form.elements.template.value
    if (name) {
      const owner = getCurrentUser()?.name || 'You'
      const p = await newProject(name, template, owner)
      saveSoon()
      openProjectInEditor(p, true)
    }
  } else if (form.id === 'rename-project-form') {
    const p = data.projects.find((x) => x.id === form.dataset.id)
    const next = form.elements.name.value.trim()
    if (p && next) {
      p.name = next
      p.updatedAt = Date.now()
      saveSoon()
      renderDashboard()
      closeDialog()
    }
  } else if (form.id === 'new-tag-form') {
    const tag = form.elements.tag.value.trim()
    if (!tag) return
    data.tags = data.tags || []
    if (data.tags.includes(tag)) {
      form.querySelector('.message').textContent = 'That tag already exists.'
      return
    }
    data.tags.push(tag)
    data.tags.sort((a, b) => a.localeCompare(b))
    saveSoon()
    renderDashboard()
    closeDialog()
  } else if (form.id === 'assign-tags-form') {
    const ids = form.dataset.ids.split(',').filter(Boolean)
    const checked = [...form.querySelectorAll('input[name="tags"]:checked')].map(
      (c) => c.value,
    )
    const extra = form.elements.newTag.value.trim()
    if (extra) {
      data.tags = data.tags || []
      if (!data.tags.includes(extra)) {
        data.tags.push(extra)
        data.tags.sort((a, b) => a.localeCompare(b))
      }
      if (!checked.includes(extra)) checked.push(extra)
    }
    const single = ids.length === 1
    for (const p of data.projects) {
      if (!ids.includes(p.id)) continue
      if (single) p.tags = [...checked]
      else p.tags = [...new Set([...(p.tags || []), ...checked])]
      p.updatedAt = Date.now()
    }
    dashSelected.clear()
    saveSoon()
    renderDashboard()
    closeDialog()
  } else if (form.id === 'google-client-form') {
    if (!isClientIdFromEnv()) {
      const cid = form.elements.clientId.value.trim()
      if (!cid || !cid.includes('.apps.googleusercontent.com')) {
        form.querySelector('.message').textContent =
          'Enter a valid Google OAuth Client ID ending in .apps.googleusercontent.com'
        return
      }
      setRuntimeGoogleClientId(cid)
    }
    await handleGoogleSignIn('select_account')
  }
})

// File filter & PDF page jump
$('file-filter').addEventListener('input', (e) => {
  filterQuery = e.target.value
  renderTree()
})

$('page-input').addEventListener('keydown', (e) => {
  if (e.key === 'Enter') {
    e.preventDefault()
    if (project) pdfAction('goto', project.name, e.target.value)
    e.target.blur()
  }
})
$('page-input').addEventListener('change', (e) => {
  if (project) pdfAction('goto', project.name, e.target.value)
})

// Settings & upload inputs
document.addEventListener('change', async (e) => {
  const id = e.target.id

  if (id === 'menu-main-file') {
    setMainDocument(e.target.value)
  } else if (id === 'menu-autocompile' || id === 'popover-autocompile') {
    data.autoCompile =
      id === 'popover-autocompile'
        ? e.target.checked
        : e.target.value === 'on'
    syncSettingsUI()
    saveSoon()
  } else if (id === 'popover-fastdraft') {
    data.fastDraft = e.target.checked
    saveSoon()
  } else if (id === 'popover-stoponerror') {
    data.stopOnFirstError = e.target.checked
    saveSoon()
  } else if (id === 'menu-theme') {
    data.theme = e.target.value
    syncSettingsUI()
    editor.configure(getEditorOpts())
    saveSoon()
  } else if (id === 'menu-font-size') {
    data.fontSize = Number(e.target.value)
    syncSettingsUI()
    saveSoon()
  } else if (id === 'menu-numbers') {
    data.numbers = e.target.value === 'on'
    editor.configure(getEditorOpts())
    saveSoon()
  } else if (id === 'menu-wrap') {
    data.wordWrap = e.target.value === 'on'
    editor.configure(getEditorOpts())
    saveSoon()
  } else if (id === 'menu-brackets') {
    data.autoCloseBrackets = e.target.value === 'on'
    editor.configure(getEditorOpts())
    saveSoon()
  } else if (id === 'upload-input') {
    const files = [...e.target.files]
    e.target.value = ''
    if (!files.length) return
    const dest = $('upload-dest')?.value ?? uploadTargetFolder
    const overwrite = $('upload-overwrite')?.checked ?? true
    const unzip = $('upload-unzip')?.checked ?? true
    await handleUploadedFiles(files, dest, overwrite, unzip)
  } else if (id === 'upload-zip-input') {
    const file = e.target.files[0]
    e.target.value = ''
    if (!file) return
    try {
      const buf = new Uint8Array(await file.arrayBuffer())
      const { files, folders } = await extractZipEntries(buf)
      if (!Object.keys(files).length) {
        throw new Error('The ZIP archive contained no valid files.')
      }
      const name = file.name.replace(/\.zip$/i, '') || 'Imported Project'
      const owner = getCurrentUser()?.name || 'You'
      const p = importZipProject(name, files, folders, owner)
      saveSoon()
      openProjectInEditor(p, true)
      setStatus(`Imported project "${name}"`, 'green')
    } catch (err) {
      openDialog('Import ZIP Project', `<p>${esc(err.message)}</p>`)
    }
  }
})

let toastTimer = null
function showEditorToast(notes) {
  const el = $('editor-toast')
  if (!el || !notes?.length) return
  el.innerHTML = `${icon('autofix', 14)}<span>${esc(notes.slice(0, 3).join(' · '))}</span>`
  el.hidden = false
  clearTimeout(toastTimer)
  toastTimer = setTimeout(() => {
    el.hidden = true
  }, 4200)
}

// =========================================================
// BOOTSTRAP (Starts on Home Page '/' unless deep-linked '/project/:id')
// =========================================================
document.addEventListener('visibilitychange', () => {
  if (document.hidden && typingSaveTimer) saveSoon()
})
window.addEventListener('pagehide', () => { if (typingSaveTimer) saveSoon() })
try {
  const savedUser = restoreSavedUser()
  data = await loadProjects(savedUser ? savedUser.sub : 'guest')

  editor = makeEditor($('editor'), {
    onChange: (text) => {
      if (!project) return
      project.files[project.active] = text
      project.dirty = true
      setStatus(
        busy ? 'Compiling…' : 'Changes to compile',
        busy ? 'amber' : 'blue',
      )
      clearTimeout(typingMetaTimer)
      typingMetaTimer = setTimeout(() => {
        renderOutline()
        updateWordCountStatus()
      }, 250)
      clearTimeout(typingSaveTimer)
      typingSaveTimer = setTimeout(() => {
        saveSoon()
      }, 600)
      scheduleAutoCompile()
    },
    onPosition: (ln, col) => {
      $('position').textContent = `Ln ${ln}, Col ${col}`
    },
    onSaveCompile: () => {
      saveAndCompile()
    },
    onAutoFix: (notes) => {
      showEditorToast(notes)
    },
    getProjectFiles: () => project?.files || {},
  })

  syncSettingsUI()
  initSplitters()

  // Route based on URL: '/' lands FIRST on the Overleaf Projects Home Dashboard!
  const initialProjectId = getRouteProjectId()
  const initialProject = initialProjectId
    ? data.projects.find((p) => p.id === initialProjectId && !p.trashed)
    : null

  if (initialProject) {
    openProjectInEditor(initialProject, false)
  } else {
    goHome(false)
  }

  // If previously signed in with Google, silently refresh cloud sync in background
  if (savedUser && navigator.onLine) {
    cloudStatus = 'needs-auth'
    renderAccountUI()
    syncWithGoogleCloud(false)
  }
} catch (e) {
  openDialog('Workspace unavailable', `<p>${esc(e.message)}</p>`)
}
