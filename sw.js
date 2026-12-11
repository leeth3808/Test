/* 오프라인 캐시: 앱 파일을 캐시해 두고, 네트워크가 되면 최신 파일로 갱신 */
const CACHE = 'fitlog-v4';
const ASSETS = [
  './', 'index.html', 'css/style.css', 'js/data.js', 'js/store.js', 'js/firebase-config.js', 'js/app.js', 'js/feed.js', 'js/importer.js',
  'manifest.webmanifest', 'icons/icon.svg', 'icons/icon-192.png', 'icons/icon-512.png',
];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(ASSETS)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (e) => {
  e.waitUntil(caches.keys()
    .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
    .then(() => self.clients.claim()));
});

// network-first: 온라인이면 최신 버전, 오프라인이면 캐시
self.addEventListener('fetch', (e) => {
  if (e.request.method !== 'GET' || new URL(e.request.url).origin !== location.origin) return;
  e.respondWith(
    fetch(e.request)
      .then((res) => {
        const copy = res.clone();
        caches.open(CACHE).then((c) => c.put(e.request, copy));
        return res;
      })
      .catch(() => caches.match(e.request).then((r) => r || caches.match('index.html'))),
  );
});
