/* global ASSETS, VERSION */
// ASSETS and VERSION are injected by Vite. Never prefetch or store HTML or API data.
const prefix = 'almiron-static-'
const cacheName = prefix + VERSION

self.addEventListener('activate', event => {
  // Let open tabs finish with their own version. No skipWaiting or forced reload.
  event.waitUntil((async () => {
    try {
      const keys = await caches.keys()
      await Promise.all(keys.filter(k => k.startsWith(prefix) && k !== cacheName).map(k => caches.delete(k)))
    } catch { /* Cache Storage unavailable */ }
    await self.clients.claim()
  })())
})

const types = {
  script: /^(application|text)\/javascript\b/i,
  style: /^text\/css\b/i,
  font: /^(font\/woff2|application\/font-woff2)\b/i,
}

self.addEventListener('fetch', event => {
  const request = event.request
  if (request.method !== 'GET' || !Object.hasOwn(types, request.destination)) return
  const url = new URL(request.url)
  if (url.origin !== self.location.origin || url.search || !ASSETS.has(url.pathname)) return
  if (request.cache !== 'default' || request.headers.has('authorization') || request.headers.has('range')) return

  event.respondWith((async () => {
    let cache
    try {
      cache = await caches.open(cacheName)
      const hit = await cache.match(request)
      if (hit) return hit
    } catch { /* Read from the network if storage is blocked. */ }

    const response = await fetch(request)
    if (cache && response.status === 200 && response.type === 'basic' && !response.redirected &&
        types[request.destination].test(response.headers.get('content-type') || '') &&
        !/private|no-store|no-cache/i.test(response.headers.get('cache-control') || '') &&
        !/cookie|authorization|\*/i.test(response.headers.get('vary') || '')) {
      event.waitUntil(cache.put(request, response.clone()).catch(() => {}))
    }
    return response
  })())
})
