// Lets the installed app open without a connection. The network always comes first, so a new version is never
// hidden by an old copy; the copy is used only when the network does not answer.
// Sign-in (/api) and Google are never touched.
const CACHE = 'amministra-v1'

self.addEventListener('install', () => self.skipWaiting())
self.addEventListener('activate', event => event.waitUntil(self.clients.claim()))

self.addEventListener('fetch', event => {
  const { request } = event
  const url = new URL(request.url)
  if (request.method !== 'GET' || url.origin !== self.location.origin || url.pathname.startsWith('/api/')) return
  const page = request.mode === 'navigate'
  // Built files have a new name at every version: the copy already saved is always the right one.
  const built = url.pathname.startsWith('/assets/')
  if (!page && !built) return
  event.respondWith((async () => {
    const cache = await caches.open(CACHE)
    const key = page ? '/' : request
    if (built) {
      const saved = await cache.match(key)
      if (saved) return saved
    }
    try {
      const response = await fetch(request)
      // Only the app's own page: not a redirect to a sign-in page or an error.
      if (response.ok && !response.redirected && (!page || url.pathname === '/')) {
        const copy = response.clone()
        event.waitUntil((page ? removeOldFiles(cache, response.clone()) : Promise.resolve()).then(() => cache.put(key, copy)))
      }
      return response
    } catch (error) {
      const saved = await cache.match(key)
      if (saved) return saved
      throw error
    }
  })())
})

/** When the page changes version, files it no longer names are deleted (parts loaded later are simply saved again). */
async function removeOldFiles(cache, response) {
  const [old, html] = await Promise.all([cache.match('/'), response.text()])
  if (!old || await old.text() === html) return
  for (const request of await cache.keys()) {
    const { pathname } = new URL(request.url)
    if (pathname.startsWith('/assets/') && !html.includes(pathname)) await cache.delete(request)
  }
}
