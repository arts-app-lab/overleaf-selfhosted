/*
 * Overleaf mobile service worker.
 *
 * Deliberately boring: it caches only the mobile layer's own static files so
 * the shim still loads on a flaky connection, and it never touches HTML,
 * project files or API responses. Nothing per-user is stored, so a shared
 * browser cannot leak one account's document to another.
 */
const CACHE = 'overleaf-mobile-v1'
const ASSETS = [
  '/overleaf-mobile.css',
  '/overleaf-mobile.js',
  '/manifest.webmanifest',
  '/olm-icon-192.png',
  '/olm-apple-touch-icon.png'
]

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE).then((cache) => cache.addAll(ASSETS)).then(() => self.skipWaiting())
  )
})

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  )
})

self.addEventListener('fetch', (event) => {
  if (event.request.method !== 'GET') return
  const url = new URL(event.request.url)
  if (url.origin !== self.location.origin) return
  if (!ASSETS.includes(url.pathname)) return
  event.respondWith(caches.match(event.request).then((hit) => hit || fetch(event.request)))
})
