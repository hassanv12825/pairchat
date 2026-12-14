// Phone notifications through the relay's Web Push support (ntfy.sh).
// The relay only learns "someone has a new message on this channel"; the notification
// text is decrypted on the phone itself (see sw.js).

import { relayBase } from './relay.js';
import { b64uDecode } from './crypto.js';

export const supported = () => 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;

/** Asks permission (must be called from a tap) and creates the push subscription. */
export async function enable() {
  const perm = await Notification.requestPermission();
  if (perm !== 'granted') throw Object.assign(new Error('Notifications are blocked'), { code: 'denied' });
  const reg = await navigator.serviceWorker.ready;
  let sub = await reg.pushManager.getSubscription();
  if (!sub) {
    const cfg = await (await fetch(relayBase() + '/v1/config')).json();
    if (!cfg.enable_web_push || !cfg.web_push_public_key) throw new Error('The relay does not support notifications');
    sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: b64uDecode(cfg.web_push_public_key) });
  }
  return sub;
}

/** The existing subscription, if notifications were turned on before. */
export async function current() {
  if (!supported() || Notification.permission !== 'granted') return null;
  const reg = await navigator.serviceWorker.getRegistration();
  return reg ? reg.pushManager.getSubscription() : null;
}

/** Tell the relay which channel(s) should wake this phone. [] = none. */
export async function setTopics(sub, topics, keepalive = false) {
  const j = sub.toJSON();
  const res = await fetch(relayBase() + '/v1/webpush', {
    method: 'POST',
    keepalive,
    body: JSON.stringify({ endpoint: j.endpoint, auth: j.keys.auth, p256dh: j.keys.p256dh, topics }),
  });
  if (!res.ok) throw new Error('Notification setup failed (' + res.status + ')');
}

/** Show a notification right away (used when a message arrives while the app is in the background). */
export async function showLocal(title, body) {
  if (!supported() || Notification.permission !== 'granted') return;
  const reg = await navigator.serviceWorker.getRegistration();
  await reg?.showNotification(title, { body, icon: 'icons/icon-192.png', badge: 'icons/icon-192.png', tag: 'pairchat', renotify: true });
}
