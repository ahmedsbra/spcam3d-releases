/* SpCam3d v1.4.2 service worker — Safari-safe.
   Caches ONLY the small app shell. Models/WASM are never cached here:
   caching 26MB of models + ORT wasm blew iPhone Safari storage/memory
   and the page crashed repeatedly on open. Old caches are deleted. */
const C = 'spcam3d-v1.4.2-shell';
const SHELL = ['./', 'index.html', 'app.js', 'engine.js', 'manifest.json', 'icon-192.png'];
self.addEventListener('install', e => {
  e.waitUntil(caches.open(C).then(c => c.addAll(SHELL)).then(() => self.skipWaiting()));
});
self.addEventListener('activate', e => {
  e.waitUntil(caches.keys()
    .then(ks => Promise.all(ks.filter(k => k !== C).map(k => caches.delete(k))))
    .then(() => self.clients.claim()));
});
self.addEventListener('fetch', e => {
  const url = new URL(e.request.url);
  const isShell = url.origin === location.origin &&
    SHELL.some(s => url.pathname.endsWith(s.replace('./', '/')) || url.pathname.endsWith('/'));
  if (!isShell) return; // models/CDN: straight to network, no cache
  e.respondWith(fetch(e.request).then(r => {
    const c = r.clone();
    caches.open(C).then(x => x.put(e.request, c)).catch(() => {});
    return r;
  }).catch(() => caches.match(e.request)));
});
