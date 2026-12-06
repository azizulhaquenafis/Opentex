const cacheName = __CACHE__
const assets = new Set(__FILES__)

self.addEventListener('install', (event) => {
  event.waitUntil(
    (async () => {
      const cache = await caches.open(cacheName)
      const queue = [...assets]
      async function fetchNext() {
        while (queue.length) {
          const path = queue.pop()
          const response = await fetch(new Request(path, { cache: 'reload' }))
          if (!response.ok) throw Error('Offline file unavailable: ' + path)
          await cache.put(path, response)
        }
      }
      try {
        await Promise.all(Array.from({ length: 6 }, fetchNext))
      } catch (error) {
        await caches.delete(cacheName)
        throw error
      }
    })(),
  )
})
self.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      for (const name of await caches.keys()) {
        if (name.startsWith('opentex-offline-') && name !== cacheName)
          await caches.delete(name)
      }
      await self.clients.claim()
    })(),
  )
})
self.addEventListener('fetch', (event) => {
  const { request } = event
  const url = new URL(request.url)
  if (request.method !== 'GET' || url.origin !== location.origin) return
  const page =
    request.mode === 'navigate' &&
    (url.pathname === '/' ||
      url.pathname === '/projects' ||
      url.pathname.startsWith('/project/'))
  const path = page ? '/index.html' : url.pathname
  if (!assets.has(path)) return
  event.respondWith(
    caches
      .open(cacheName)
      .then(async (cache) => (await cache.match(path)) || fetch(request)),
  )
})
