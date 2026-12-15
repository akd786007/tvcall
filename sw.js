// TV Call: shows a call alert when a TV calls this phone while the calling page is closed.
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', e => e.waitUntil(self.clients.claim()));

self.addEventListener('push', e => {
  let d = {};
  try { d = e.data ? e.data.json() : {}; } catch (x) {}
  const title = String(d.title || 'Your TV is calling').slice(0, 80);
  e.waitUntil(self.registration.showNotification(title, {
    body: String(d.body || 'Tap to answer the video call.').slice(0, 160),
    tag: 'tvcall-call',
    renotify: true,
    requireInteraction: true,
    icon: 'icon-192.png',
    badge: 'icon-192.png',
    vibrate: [400, 200, 400, 200, 400],
    data: { url: './?answer=1', t: Date.now() }
  }));
});

self.addEventListener('notificationclick', e => {
  e.notification.close();
  const url = new URL('./?answer=1', self.registration.scope).href;
  e.waitUntil(self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(list => {
    for (const c of list) {
      if (c.url.indexOf(self.registration.scope) === 0 && 'focus' in c) {
        c.postMessage({ t: 'answer' });
        return c.focus();
      }
    }
    return self.clients.openWindow(url);
  }));
});
