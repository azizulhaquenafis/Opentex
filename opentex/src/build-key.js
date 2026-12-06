// Imported assets are replaced, never mutated in place. Hash each binary once.
const assetHashes = new WeakMap()
const encode = new TextEncoder()
let last = null
async function digest(bytes) {
  const hash = await crypto.subtle.digest('SHA-256', bytes)
  return Array.from(new Uint8Array(hash), (n) =>
    n.toString(16).padStart(2, '0'),
  ).join('')
}

export async function buildKey(files, mainFile, fastDraft, stopOnFirstError) {
  const now = new Date()
  const day = [now.getFullYear(), now.getMonth(), now.getDate()].join('-')
  const mode = JSON.stringify([day, mainFile, !!fastDraft, !!stopOnFirstError])
  const paths = Object.keys(files)
  if (
    last?.mode === mode &&
    last.count === paths.length &&
    paths.every(
      (path) =>
        Object.hasOwn(last.files, path) && files[path] === last.files[path],
    )
  )
    return last.key
  // Preserve time-dependent and randomized TeX output on explicit recompilation.
  if (
    Object.values(files).some(
      (value) =>
        typeof value === 'string' &&
        /\\(?:time|pdfelapsedtime|elapsedtime|uniformdeviate|normaldeviate|randomseed|pdfuniformdeviate|pdfrandomseed)\b/.test(
          value,
        ),
    )
  )
    return null
  const entries = await Promise.all(
    Object.keys(files)
      .sort()
      .map(async (path) => {
        const file = files[path]
        if (typeof file === 'string') return [path, 'text', file]
        if (!assetHashes.has(file)) assetHashes.set(file, digest(file))
        return [path, 'binary', await assetHashes.get(file)]
      }),
  )
  const key = await digest(
    encode.encode(JSON.stringify([__OPENTEX_ENGINE_VERSION__, mode, entries])),
  )
  last = { mode, files, count: paths.length, key }
  return key
}
