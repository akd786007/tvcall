// TV Call: shows call alerts when a TV calls this phone while the calling page is closed.
// The TV repeats the alert every few seconds while it rings, so the phone keeps sounding.
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', e => e.waitUntil(self.clients.claim()));

function closeRings() {
  if (!self.registration.getNotifications) return Promise.resolve();
  return self.registration.getNotifications().then(list => {
    list.forEach(n => { if (!n.data || n.data.kind !== 'missed') n.close(); });
  }).catch(() => {});
}

self.addEventListener('push', e => {
  let d = {};
  try { d = e.data ? e.data.json() : {}; } catch (x) {}
  const missed = d.t === 'missed';
  const title = String(d.title || (missed ? 'Missed call from your TV' : 'Your TV is calling')).slice(0, 80);
  const body = String(d.body || (missed ? 'Tap to open TV Call.' : 'Tap to answer the video call.')).slice(0, 160);
  e.waitUntil(closeRings().then(() => self.registration.showNotification((missed ? '' : '📞 ') + title, {
    body,
    // a new tag each time, so every repeat plays the sound again (the old one was closed above)
    tag: missed ? 'tvcall-missed' : 'tvcall-ring-' + Date.now(),
    renotify: true,
    requireInteraction: !missed,
    silent: false,
    icon: 'icon-192.png',
    badge: 'icon-192.png',
    vibrate: missed ? [200] : [600, 300, 600, 300, 600],
    data: { kind: missed ? 'missed' : 'call', t: Date.now() }
  })));
});

self.addEventListener('notificationclick', e => {
  const n = e.notification, d = n.data || {};
  n.close();
  // a call alert answers the call, if the TV is still calling (it gives up after about a minute)
  const answer = d.kind === 'call' && Date.now() - (d.t || 0) < 70000;
  const url = new URL(answer ? './?answer=1' : './', self.registration.scope).href;
  e.waitUntil(closeRings().then(() => self.clients.matchAll({ type: 'window', includeUncontrolled: true })).then(list => {
    for (const c of list) {
      if (c.url.indexOf(self.registration.scope) === 0 && 'focus' in c) {
        if (answer) c.postMessage({ t: 'answer' });
        return c.focus();
      }
    }
    return self.clients.openWindow(url);
  }));
});
