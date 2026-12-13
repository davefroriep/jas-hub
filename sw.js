const CACHE_NAME = 'jas-hub-v1.47';
const CORE_ASSETS = [
  './',
  './index.html',
  './style.css?v=1.47',
  './app.js?v=1.47',
  './manifest.json',
  './icon-192.png',
  './icon-512.png',
  './data/app_data.json',
  './downloads/JAS_Encore_Philly_2026_FINAL_Backup.xlsx'
];

self.addEventListener('install', event => {
  event.waitUntil(
    caches.open(CACHE_NAME).then(cache => cache.addAll(CORE_ASSETS))
  );
  self.skipWaiting();
});

self.addEventListener('activate', event => {
  event.waitUntil(
    caches.keys().then(keys =>
      Promise.all(keys.filter(k => k !== CACHE_NAME).map(k => caches.delete(k)))
    )
  );
  self.clients.claim();
});

// Network-first with fast offline cache fallback for HTML/JS/CSS/JSON so updates show up immediately,
// while still opening instantaneously in zero-bar arena offline conditions.
self.addEventListener('fetch', event => {
  const url = new URL(event.request.url);
  if (event.request.method !== 'GET') return;
  if (url.hostname.includes('firebaseio.com') || url.hostname.includes('googleapis.com') || url.hostname.includes('gstatic.com')) {
    return;
  }
  if (url.pathname.endsWith('scores_data.json')) {
    event.respondWith(fetch(event.request));
    return;
  }

  event.respondWith(
    fetch(event.request)
      .then(resp => {
        if (resp && resp.status === 200 && url.origin === self.location.origin) {
          const clone = resp.clone();
          caches.open(CACHE_NAME).then(cache => cache.put(event.request, clone));
        }
        return resp;
      })
      .catch(() => caches.match(event.request).then(r => r || (event.request.mode === 'navigate' ? caches.match('./index.html') : undefined)))
  );
});
