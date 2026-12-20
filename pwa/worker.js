/* global ASSETS, VERSION */
// ASSETS and VERSION are injected by Vite. Never prefetch or store HTML or API data.
const prefix = 'almiron-static-'
const cacheName = prefix + VERSION

self.addEventListener('message', event => {
  if (event.data === 'admin-probe') event.ports[0]?.postMessage('admin-ready')
  if (event.data === 'homework-probe') event.ports[0]?.postMessage('homework-ready')
})

self.addEventListener('push', event => {
  let message
  try { message = event.data.json() } catch { return }
  const texts = {
    assigned: 'Новое домашнее задание. Открой, чтобы посмотреть условия.',
    reviewed: 'Преподаватель проверил работу. Открой, чтобы узнать результат.',
    submitted: 'Новая работа ждёт проверки.',
    resubmitted: 'Ученик повторно сдал работу. Откройте очередь проверки.',
  }
  if (!Object.hasOwn(texts, message?.kind)) return
  const admin = message.kind === 'submitted' || message.kind === 'resubmitted'
  const info = admin && message.submission
  let title = 'Альмирон'
  let body = texts[message.kind]
  if (info) {
    const eventTitle = message.kind === 'submitted' ? 'ДЗ на проверку' : 'Повторная сдача'
    title = info.student ? info.student + ' · ' + eventTitle : eventTitle
    const attempt = Number.isInteger(info.number) && info.number > 0 ? 'Попытка №' + info.number : ''
    body = [attempt, info.task].filter(Boolean).join(' · ') || body
  }
  event.waitUntil(self.registration.showNotification(title, {
    body, icon: '/brand/almiron-192.png', tag: 'homework-' + message.tag, data: { homework: true, admin },
  }))
})

self.addEventListener('notificationclick', event => {
  if (!event.notification.data?.homework) return
  event.notification.close()
  event.waitUntil((async () => {
    const url = new URL(event.notification.data.admin ? '/homework-queue' : '/my-homework', self.location.origin).href
    const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true })
    const existing = windows.find(client => client.url === url)
    if (existing) return existing.focus()
    return self.clients.openWindow(url)
  })())
})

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
