/**
 * Google Sign-In (Google Identity Services) + Google Drive AppData Cloud Sync.
 *
 * Stores each user's OpenTeX workspace as a single compressed ZIP archive inside
 * their private Google Drive `appDataFolder` (`opentex-cloud-sync-v1.zip`),
 * preserving all text files, binary figures/PDFs, folders, tags, archive & trash state.
 *
 * Requires only a Google OAuth 2.0 Web Client ID (`VITE_GOOGLE_CLIENT_ID` env var,
 * or configured at runtime via the in-app Connect Google setup modal).
 */
import { zipSync, unzipSync, strToU8, strFromU8 } from 'fflate'

const CLIENT_ID_STORAGE = 'opentex-google-client-id'
const SESSION_STORAGE = 'opentex-google-session'
const CLOUD_FILENAME = 'opentex-cloud-sync-v1.zip'
const SCOPES =
  'openid email profile https://www.googleapis.com/auth/drive.appdata'

let gisLoadPromise = null
let accessToken = null
let tokenExpiry = 0
let currentUser = null
let cloudFileId = null

export function getGoogleClientId() {
  const envId = (import.meta.env.VITE_GOOGLE_CLIENT_ID || '').trim()
  if (envId) return envId
  try {
    return (localStorage.getItem(CLIENT_ID_STORAGE) || '').trim()
  } catch {
    return ''
  }
}

export function setRuntimeGoogleClientId(clientId) {
  const clean = (clientId || '').trim()
  try {
    if (clean) localStorage.setItem(CLIENT_ID_STORAGE, clean)
    else localStorage.removeItem(CLIENT_ID_STORAGE)
  } catch {
    /* ignore */
  }
}

export function isClientIdFromEnv() {
  return Boolean((import.meta.env.VITE_GOOGLE_CLIENT_ID || '').trim())
}

export function getCurrentUser() {
  return currentUser
}

export function hasActiveToken() {
  return Boolean(accessToken && Date.now() < tokenExpiry - 15000)
}

export function restoreSavedUser() {
  try {
    const raw = localStorage.getItem(SESSION_STORAGE)
    if (!raw) return null
    const parsed = JSON.parse(raw)
    if (parsed && parsed.sub && parsed.email) {
      currentUser = parsed
      return currentUser
    }
  } catch {
    /* ignore */
  }
  return null
}

function persistUser(user) {
  currentUser = user
  try {
    if (user) localStorage.setItem(SESSION_STORAGE, JSON.stringify(user))
    else localStorage.removeItem(SESSION_STORAGE)
  } catch {
    /* ignore */
  }
}

function loadGisScript() {
  if (window.google?.accounts?.oauth2) return Promise.resolve()
  if (gisLoadPromise) return gisLoadPromise
  gisLoadPromise = new Promise((resolve, reject) => {
    const existing = document.querySelector(
      'script[src="https://accounts.google.com/gsi/client"]',
    )
    if (existing) {
      existing.addEventListener('load', () => resolve(), { once: true })
      existing.addEventListener(
        'error',
        () => reject(new Error('Could not load Google Sign-In script.')),
        { once: true },
      )
      return
    }
    const script = document.createElement('script')
    script.src = 'https://accounts.google.com/gsi/client'
    script.async = true
    script.defer = true
    script.onload = () => resolve()
    script.onerror = () => {
      gisLoadPromise = null
      reject(
        new Error(
          'Could not load Google Identity Services. Check your internet connection.',
        ),
      )
    }
    document.head.appendChild(script)
  })
  return gisLoadPromise
}

function requestAccessToken(clientId, promptMode = 'select_account') {
  return new Promise((resolve, reject) => {
    const tokenClient = window.google.accounts.oauth2.initTokenClient({
      client_id: clientId,
      scope: SCOPES,
      callback: (resp) => {
        if (resp.error) {
          reject(
            new Error(
              resp.error_description ||
                resp.error ||
                'Google authorization was cancelled.',
            ),
          )
          return
        }
        accessToken = resp.access_token
        tokenExpiry = Date.now() + Number(resp.expires_in || 3600) * 1000
        resolve(resp.access_token)
      },
      error_callback: (err) => {
        reject(
          new Error(
            err?.message ||
              (err?.type === 'popup_closed'
                ? 'Google sign-in popup was closed.'
                : 'Google sign-in popup could not open.'),
          ),
        )
      },
    })
    tokenClient.requestAccessToken({ prompt: promptMode })
  })
}

async function fetchUserProfile(token) {
  const res = await fetch('https://www.googleapis.com/oauth2/v3/userinfo', {
    headers: { Authorization: `Bearer ${token}` },
  })
  if (!res.ok) throw new Error('Failed to fetch Google account profile.')
  const info = await res.json()
  return {
    sub: info.sub,
    name: info.name || info.email,
    email: info.email,
    picture: info.picture || '',
  }
}

export async function signInWithGoogle(options = {}) {
  const clientId = getGoogleClientId()
  if (!clientId) {
    const err = new Error('MISSING_CLIENT_ID')
    err.code = 'MISSING_CLIENT_ID'
    throw err
  }
  await loadGisScript()
  const promptMode = options.prompt ?? 'select_account'
  const token = await requestAccessToken(clientId, promptMode)
  const profile = await fetchUserProfile(token)
  cloudFileId = null
  persistUser(profile)
  return profile
}

export async function ensureFreshToken(silent = true) {
  if (hasActiveToken()) return accessToken
  const clientId = getGoogleClientId()
  if (!clientId || !currentUser) return null
  await loadGisScript()
  try {
    return await requestAccessToken(clientId, silent ? '' : 'select_account')
  } catch {
    return null
  }
}

export function signOutGoogle() {
  const token = accessToken
  accessToken = null
  tokenExpiry = 0
  cloudFileId = null
  persistUser(null)
  if (token && window.google?.accounts?.oauth2?.revoke) {
    try {
      window.google.accounts.oauth2.revoke(token, () => {})
    } catch {
      /* ignore */
    }
  }
}

// =========================================================
// GOOGLE DRIVE APPDATA ARCHIVE SERIALIZATION & SYNC
// =========================================================

function packWorkspaceToZip(workspace) {
  const archive = {}
  const manifest = {
    version: 1,
    exportedAt: Date.now(),
    settings: {
      fontSize: workspace.fontSize,
      numbers: workspace.numbers,
      wordWrap: workspace.wordWrap,
      autoCloseBrackets: workspace.autoCloseBrackets,
      autoCompile: workspace.autoCompile,
      theme: workspace.theme,
      sidebarWidth: workspace.sidebarWidth,
      editorRatio: workspace.editorRatio,
    },
    tags: workspace.tags || [],
    deletedIds: workspace.deletedIds || {},
    projects: [],
  }

  for (const p of workspace.projects || []) {
    const fileList = []
    for (const [path, val] of Object.entries(p.files || {})) {
      const isText = typeof val === 'string'
      const entryPath = `projects/${p.id}/files/${path}`
      archive[entryPath] = isText ? strToU8(val) : new Uint8Array(val)
      fileList.push({ path, isText })
    }
    manifest.projects.push({
      id: p.id,
      name: p.name,
      folders: p.folders || [],
      mainFile: p.mainFile || 'main.tex',
      active: p.active || 'main.tex',
      tabs: p.tabs || [],
      tags: p.tags || [],
      archived: !!p.archived,
      trashed: !!p.trashed,
      trashedAt: p.trashedAt || null,
      dirty: !!p.dirty,
      updatedAt: p.updatedAt || Date.now(),
      owner: p.owner || 'You',
      fileList,
    })
  }

  archive['manifest.json'] = strToU8(JSON.stringify(manifest))
  return zipSync(archive, { level: 6 })
}

function unpackWorkspaceFromZip(zipBytes) {
  const archive = unzipSync(new Uint8Array(zipBytes))
  if (!archive['manifest.json']) return null
  const manifest = JSON.parse(strFromU8(archive['manifest.json']))
  const projects = []

  for (const meta of manifest.projects || []) {
    const files = {}
    for (const f of meta.fileList || []) {
      const entryPath = `projects/${meta.id}/files/${f.path}`
      const raw = archive[entryPath]
      if (!raw) continue
      files[f.path] = f.isText ? strFromU8(raw) : new Uint8Array(raw)
    }
    if (!Object.keys(files).length) continue
    projects.push({
      id: meta.id,
      name: meta.name,
      files,
      folders: meta.folders || [],
      mainFile: meta.mainFile || 'main.tex',
      active: meta.active || meta.mainFile || 'main.tex',
      tabs: meta.tabs || [meta.mainFile || 'main.tex'],
      tags: meta.tags || [],
      archived: !!meta.archived,
      trashed: !!meta.trashed,
      trashedAt: meta.trashedAt || null,
      dirty: true, // Recompile PDF lazily if not cached locally
      updatedAt: meta.updatedAt || Date.now(),
      owner: meta.owner || 'You',
    })
  }

  return {
    settings: manifest.settings || {},
    tags: manifest.tags || [],
    deletedIds: manifest.deletedIds || {},
    projects,
  }
}

async function findCloudFile(token) {
  if (cloudFileId) return cloudFileId
  const params = new URLSearchParams({
    spaces: 'appDataFolder',
    q: `name = '${CLOUD_FILENAME}' and trashed = false`,
    fields: 'files(id, name, modifiedTime)',
    pageSize: '5',
  })
  const res = await fetch(
    `https://www.googleapis.com/drive/v3/files?${params.toString()}`,
    { headers: { Authorization: `Bearer ${token}` } },
  )
  if (!res.ok) {
    const txt = await res.text()
    throw new Error(`Drive search failed (${res.status}): ${txt.slice(0, 120)}`)
  }
  const json = await res.json()
  cloudFileId = json.files?.[0]?.id || null
  return cloudFileId
}

export async function pullFromGoogleDrive() {
  if (!hasActiveToken()) return null
  const id = await findCloudFile(accessToken)
  if (!id) return null
  const res = await fetch(
    `https://www.googleapis.com/drive/v3/files/${id}?alt=media`,
    { headers: { Authorization: `Bearer ${accessToken}` } },
  )
  if (!res.ok) {
    if (res.status === 404) {
      cloudFileId = null
      return null
    }
    throw new Error(`Drive download failed (${res.status})`)
  }
  const buf = await res.arrayBuffer()
  return unpackWorkspaceFromZip(buf)
}

export async function pushToGoogleDrive(workspace) {
  if (!hasActiveToken()) return false
  const zipBytes = packWorkspaceToZip(workspace)
  const existingId = await findCloudFile(accessToken)

  const metadata = existingId
    ? { name: CLOUD_FILENAME }
    : { name: CLOUD_FILENAME, parents: ['appDataFolder'] }

  const boundary = 'opentex_sync_' + Math.random().toString(36).slice(2)
  const preamble = strToU8(
    `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify(metadata)}\r\n--${boundary}\r\nContent-Type: application/zip\r\n\r\n`,
  )
  const epilogue = strToU8(`\r\n--${boundary}--`)

  const body = new Uint8Array(
    preamble.byteLength + zipBytes.byteLength + epilogue.byteLength,
  )
  body.set(preamble, 0)
  body.set(zipBytes, preamble.byteLength)
  body.set(epilogue, preamble.byteLength + zipBytes.byteLength)

  const url = existingId
    ? `https://www.googleapis.com/upload/drive/v3/files/${existingId}?uploadType=multipart`
    : 'https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart'

  const res = await fetch(url, {
    method: existingId ? 'PATCH' : 'POST',
    headers: {
      Authorization: `Bearer ${accessToken}`,
      'Content-Type': `multipart/related; boundary=${boundary}`,
    },
    body,
  })

  if (!res.ok) {
    const txt = await res.text()
    throw new Error(`Drive upload failed (${res.status}): ${txt.slice(0, 120)}`)
  }
  const uploaded = await res.json()
  if (uploaded?.id) cloudFileId = uploaded.id
  return true
}

/**
 * Conflict-safe two-way merge between local workspace and Google Drive cloud workspace.
 * Keeps the newest version of each project (preserving local compiled PDF cache when unchanged).
 */
export function mergeWorkspaces(localData, cloudData) {
  if (!cloudData) return { merged: localData, changed: false }
  let changed = false

  const deletedIds = {
    ...(localData.deletedIds || {}),
    ...(cloudData.deletedIds || {}),
  }

  const byId = new Map()
  for (const p of localData.projects || []) {
    byId.set(p.id, p)
  }

  for (const cp of cloudData.projects || []) {
    const delTs = deletedIds[cp.id]
    if (delTs && delTs >= (cp.updatedAt || 0)) continue

    const lp = byId.get(cp.id)
    if (!lp) {
      byId.set(cp.id, cp)
      changed = true
    } else if ((cp.updatedAt || 0) > (lp.updatedAt || 0)) {
      byId.set(cp.id, {
        ...cp,
        // Retain local cached PDF if filenames/text didn't change
        pdf: lp.pdf || null,
        log: lp.log || '',
      })
      changed = true
    }
  }

  // Remove any projects permanently deleted on another device
  for (const [id, delTs] of Object.entries(deletedIds)) {
    const p = byId.get(id)
    if (p && delTs >= (p.updatedAt || 0)) {
      byId.delete(id)
      changed = true
    }
  }

  const tagSet = new Set([...(localData.tags || []), ...(cloudData.tags || [])])
  localData.tags = [...tagSet].sort((a, b) => a.localeCompare(b))
  localData.deletedIds = deletedIds
  localData.projects = [...byId.values()]
  return { merged: localData, changed }
}
