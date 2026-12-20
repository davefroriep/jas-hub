const CACHE_NAME = 'jas-hub-v1.68';
const CORE_ASSETS = [
  './',
  './index.html',
  './style.css?v=1.68',
  './app.js?v=1.68',
  './manifest.json',
  './icon-192.png',
  './icon-512.png',
  './apple-touch-icon.png',
  './coach-sheet.html',
  './scores/',
  './scores/index.html',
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
            .catch(() => {})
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

function fetchWithTimeout(request, timeoutMs = 1800) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  return fetch(request.url, { cache: 'no-cache', signal: controller.signal })
    .finally(() => clearTimeout(timer));
}

// Arena "lie-fi" resilient caching:
//   - scores_data.json: network-only (RTDB is primary live feed)
//   - app_data.json: network-first with strict 1.8s AbortController timeout -> instant cache fallback
//   - HTML/CSS/JS/icons: Stale-While-Revalidate -> <100ms cold open even on 1-bar convention Wi-Fi
self.addEventListener('fetch', event => {
  const url = new URL(event.request.url);
  if (event.request.method !== 'GET' || url.origin !== self.location.origin) return;
  if (url.pathname.endsWith('scores_data.json')) {
    event.respondWith(
      fetch(event.request.url, { cache: 'no-store' })
        .then(resp => {
          if (resp && resp.status === 200) {
            const clone = resp.clone();
            caches.open(CACHE_NAME).then(cache => cache.put(event.request, clone));
          }
          return resp;
        })
        .catch(() => caches.match(event.request, { ignoreSearch: true }))
    );
    return;
  }

  if (url.pathname.endsWith('app_data.json')) {
    event.respondWith(
      fetchWithTimeout(event.request, 1800)
        .then(resp => {
          if (resp && resp.status === 200) {
            const clone = resp.clone();
            caches.open(CACHE_NAME).then(cache => cache.put(event.request, clone));
          }
          return resp;
        })
        .catch(() => caches.match(event.request, { ignoreSearch: true }))
    );
    return;
  }

  event.respondWith(
    caches.match(event.request, { ignoreSearch: true }).then(cached => {
      const netPromise = fetchWithTimeout(event.request, 4000)
        .then(resp => {
          if (resp && resp.status === 200) {
            const clone = resp.clone();
            caches.open(CACHE_NAME).then(cache => cache.put(event.request, clone));
          }
          return resp;
        })
        .catch(() => cached || (event.request.mode === 'navigate' ? caches.match('./index.html') : undefined));
      return cached || netPromise;
    })
  );
});
