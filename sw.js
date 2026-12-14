// Service worker: lets PairChat be installed on the home screen, open without network,
// and show notifications. Only the app's own files are cached. Chat data never passes through here.
const CACHE = 'pairchat-v10';
const FILES = [
  './', './index.html', './css/style.css', './manifest.webmanifest',
  './js/app.js', './js/crypto.js', './js/store.js', './js/relay.js', './js/push.js', './js/call.js', './js/theme.js', './js/config.js',
  './icons/icon-192.png', './icons/icon-512.png', './icons/apple-touch-icon.png',
];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(FILES)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

// Network first (so updates you push to GitHub arrive right away), cache as fallback.
self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.method !== 'GET' || new URL(req.url).origin !== location.origin) return;
  e.respondWith(
    fetch(req)
      .then((res) => {
        if (res.ok) {
          const copy = res.clone();
          caches.open(CACHE).then((c) => c.put(req, copy));
        }
        return res;
      })
      .catch(() => caches.match(req, { ignoreSearch: true })),
  );
});

// ───────────── Notifications ─────────────
// The relay wakes the phone with an encrypted "you have a message" ping. We decrypt it here
// with the current chat's key (kept on the phone only while a chat is active) to see whether
// it's a message or a photo. The message text itself is never put in a notification.

self.addEventListener('push', (event) => {
  event.waitUntil(showPushNotification(event));
});

async function showPushNotification(event) {
  let title = 'PairChat';
  let body = '💬 New message';
  let data = {};
  let tag = 'pairchat';
  try { data = event.data ? event.data.json() : {}; } catch { /* ignore */ }

  if (data.event === 'subscription_expiring') {
    body = 'Open PairChat to keep notifications working.';
  } else {
    const ping = data.message && data.message.message;
    if (typeof ping === 'string' && ping.startsWith('pc1n.')) {
      const info = await decryptPing(ping.slice(5));
      if (info) {
        if (info.kind === 'call') { body = '📞 Incoming voice call'; tag = 'pairchat-call'; }
        else body = info.kind === 'image' ? '📷 Photo' : '💬 New message';
      }
    }
  }
  // Always show something: phones stop delivering to apps that receive pushes silently.
  await self.registration.showNotification(title, {
    body, icon: 'icons/icon-192.png', badge: 'icons/icon-192.png', tag, renotify: true,
  });
}

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  event.waitUntil((async () => {
    const wins = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    for (const w of wins) if ('focus' in w) return w.focus();
    return self.clients.openWindow('./');
  })());
});

function readLastChat() {
  return new Promise((resolve) => {
    const req = indexedDB.open('pairchat');
    req.onerror = () => resolve(null);
    req.onsuccess = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains('kv')) { db.close(); resolve(null); return; }
      const get = db.transaction('kv').objectStore('kv').get('lastChat');
      get.onsuccess = () => { db.close(); resolve(get.result || null); };
      get.onerror = () => { db.close(); resolve(null); };
    };
  });
}

async function decryptPing(b64) {
  try {
    const chat = await readLastChat();
    if (!chat) return null;
    const bin = atob(b64.replace(/-/g, '+').replace(/_/g, '/'));
    const bytes = Uint8Array.from(bin, (c) => c.charCodeAt(0));
    const plain = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: bytes.subarray(0, 12), additionalData: new TextEncoder().encode('pairchat|v2|notify|' + chat.topic) },
      chat.chatKey, bytes.subarray(12));
    return JSON.parse(new TextDecoder().decode(plain));
  } catch {
    return null;
  }
}
