/* 무한매수법 매매 시트 서비스워커 — 오프라인에서도 앱 셸이 열리도록 캐시 */
const CACHE = 'mm-v1.2';
const ASSETS = ['./', './index.html', './manifest.json', './icon-192.png', './icon-512.png'];

self.addEventListener('install', e => {
  e.waitUntil(caches.open(CACHE).then(c => c.addAll(ASSETS)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', e => {
  e.waitUntil(
    caches.keys()
      .then(ks => Promise.all(ks.filter(k => k !== CACHE).map(k => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', e => {
  if (e.request.method !== 'GET') return;
  const u = new URL(e.request.url);
  const own = u.origin === location.origin;
  const cdn = u.hostname === 'cdn.jsdelivr.net'; // Chart.js · Pretendard 폰트
  if (!own && !cdn) return; // 시세 API는 네트워크 직접 — 실패 시 앱 내 localStorage 캐시가 폴백
  // 네트워크 우선(항상 최신), 실패하면 캐시 폴백(오프라인)
  e.respondWith(
    fetch(e.request).then(r => {
      if (r && (r.ok || r.type === 'opaque')) {
        const cp = r.clone();
        caches.open(CACHE).then(c => c.put(e.request, cp));
      }
      return r;
    }).catch(() => caches.match(e.request, { ignoreSearch: own }))
  );
});
