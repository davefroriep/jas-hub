const CACHE_NAME = 'jas-hub-v1.56';
const CORE_ASSETS = [
  './',
  './index.html',
  './style.css?v=1.56',
  './app.js?v=1.56',
  './manifest.json',
  './icon-192.png',
  './icon-512.png',
  './data/app_data.json',
  './downloads/SU_BATB_2027_Block_Schedule.pdf'
];

self.addEventListener('install', event => {
  event.waitUntil(
    caches.open(CACHE_NAME).then(cache =>
      Promise.all(
        CORE_ASSETS.map(asset =>
          fetch(new Request(asset, { cache: 'no-cache' }))
            .then(resp => { if (resp && resp.ok) return cache.put(asset, resp); })
        )
      )
    )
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

// Network-first (bypassing HTTP cache) with fast offline cache fallback for HTML/JS/CSS/JSON so updates show up immediately,
// while still opening instantaneously in zero-bar arena offline conditions.
self.addEventListener('fetch', event => {
  const url = new URL(event.request.url);
  if (event.request.method !== 'GET' || url.origin !== self.location.origin) return;
  if (url.pathname.endsWith('scores_data.json')) {
    event.respondWith(fetch(event.request.url, { cache: 'no-store' }));
    return;
  }

  event.respondWith(
    fetch(event.request.url, { cache: 'no-cache' })
      .then(resp => {
        if (resp && resp.status === 200) {
          const clone = resp.clone();
          caches.open(CACHE_NAME).then(cache => cache.put(event.request, clone));
        }
        return resp;
      })
      .catch(() =>
        caches.match(event.request, { ignoreSearch: true })
          .then(r => r || (event.request.mode === 'navigate' ? caches.match('./index.html') : undefined))
      )
  );
});
