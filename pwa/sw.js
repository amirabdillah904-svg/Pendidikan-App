const CACHE_NAME = 'alrifaie-pwa-v33';
const CORE_ASSETS = [
  './',
  './index.html',
  './version.json',
  './qr-lib.js',
  './admin-settings-module.js',
  './nfc-qr-module.js',
  './smart-features-module.js',
  './app-update-module.js',
  './manifest.json',
  './icon-192.png',
  './icon-512.png',
  './login-school-hero.jpg',
  './login-auth-badge.jpg',
  './login-wali-family.jpg'
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME)
      .then((cache) => cache.addAll(CORE_ASSETS))
      .catch(() => {})
  );
  // Biarkan SW baru menunggu jika halaman sudah dikontrol SW lama,
  // agar notifikasi "Pembaruan Tersedia" dapat tampil rapi lalu aktif saat user klik Perbarui.
  if (!self.registration || !self.registration.active) {
    self.skipWaiting();
  }
});

self.addEventListener('message', (event) => {
  if (event.data && event.data.type === 'SKIP_WAITING') {
    self.skipWaiting();
  }
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k)))
    ).then(() => clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  if (event.request.method !== 'GET' || event.request.url.includes('script.google.com')) {
    return;
  }
  // version.json selalu ambil langsung dari jaringan agar deteksi update akurat
  if (/version\.json(\?|$)/i.test(event.request.url)) {
    event.respondWith(
      fetch(event.request, { cache: 'no-store' }).catch(() => caches.match(event.request))
    );
    return;
  }
  event.respondWith(
    fetch(event.request)
      .then((response) => {
        const isJsQrCdn = /jsqr/i.test(event.request.url);
        if (response && (response.status === 200 || (isJsQrCdn && response.type === 'opaque')) && (response.type === 'basic' || isJsQrCdn)) {
          const copy = response.clone();
          caches.open(CACHE_NAME).then((cache) => cache.put(event.request, copy)).catch(() => {});
        }
        return response;
      })
      .catch(() => caches.match(event.request))
  );
});
