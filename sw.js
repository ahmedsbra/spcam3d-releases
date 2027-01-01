/* SpCam3d v1.5.1 KILL SWITCH: removes the old service worker and
   every cache, then reloads open pages once so they run fresh code
   with no SW. The app itself never registers a SW again. */
self.addEventListener('install', e => { self.skipWaiting(); });
self.addEventListener('activate', e => {
  e.waitUntil((async () => {
    try { const ks = await caches.keys(); await Promise.all(ks.map(k => caches.delete(k))); } catch (err) {}
    try { await self.registration.unregister(); } catch (err) {}
    const cs = await self.clients.matchAll({ type: 'window' });
    cs.forEach(c => { try { c.navigate(c.url); } catch (err) {} });
  })());
});
