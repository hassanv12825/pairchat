import * as C from './crypto.js';
import * as S from './store.js';
import * as R from './relay.js';
import * as P from './push.js';
import * as Call from './call.js';

// PairChat keeps the conversation ONLY in memory. Nothing about it is written to the phone.
// When either person closes the app, the conversation is gone on both phones and
// each phone gets a brand-new chat code.
//
// How the other phone learns that you left:
//  1. When the app closes normally, it sends an encrypted "bye" right away.
//  2. If the phone killed the app silently (common on phones), it couldn't say goodbye.
//     So the next time PairChat starts, it sends the "bye" first. For that one purpose it
//     remembers the old chat's address and key, and forgets them right after.

const $ = (id) => document.getElementById(id);
const SCREENS = ['loading', 'error', 'waiting', 'chat'];
const HOUR = 3600_000;
const MAX_IMAGE_BYTES = 500_000;
const RESEND_TEXT_AFTER = 11 * HOUR;  // relay keeps text 12 h
const RESEND_FILE_AFTER = 2.5 * HOUR; // relay keeps files 3 h
const PING_AFTER = 8000;              // no confirmation by then → partner is away → notify them
const PING_GAP = 60_000;              // at most one notification per minute

const ICON_CLOCK = '<svg class="tick pending" viewBox="0 0 16 16"><path fill="currentColor" d="M8 1.5a6.5 6.5 0 1 0 0 13 6.5 6.5 0 0 0 0-13zm0 1.4a5.1 5.1 0 1 1 0 10.2A5.1 5.1 0 0 1 8 2.9zM7.3 4.5v4l3.2 1.9.7-1.1-2.5-1.5V4.5z"/></svg>';
const ICON_SENT = '<svg class="tick" viewBox="0 0 14 11"><path fill="none" stroke="currentColor" stroke-width="1.7" d="M1.5 6l3.5 3.5L12.5 2"/></svg>';
const ICON_DELIVERED = '<svg class="tick delivered" viewBox="0 0 20 11"><path fill="none" stroke="currentColor" stroke-width="1.7" d="M1 6l3.5 3.5L11 2M8.2 8.7l.8.8L16.5 2"/></svg>';

let hiddenAt = 0;
let st = freshSession();

function freshSession() {
  return {
    role: null,            // 'A' = made the code, 'B' = joined with the partner's code
    secret: null, topic: null, identity: null, peerRaw: null, chatKey: null,
    verified: false, clearedAt: 0,
    messages: [], urls: new Map(), outbox: new Map(), tombstones: new Set(),
    seen: new Set(), lastTime: 0, acked: new Set(), pendingAcks: new Set(), ackTimer: null,
    sub: null, online: false, queue: Promise.resolve(),
    flushing: false, flushAgain: false, flushTimer: null, stick: true, ended: false,
    myNotifyTopic: null, peerNotifyTopic: null, pushSub: null, notifyOn: false, peerNotify: false,
    pingTimer: null, lastPing: 0,
  };
}

const aadEvent = (topic) => `pairchat|v2|event|${topic}`;
const aadHello = (topic) => `pairchat|v2|hello|${topic}`;
const aadNotify = (topic) => `pairchat|v2|notify|${topic}`;

// ───────────────────────────── start-up ─────────────────────────────

wireUi();
init().catch((e) => { console.error(e); fatal('PairChat could not start: ' + (e.message || e)); });

async function init() {
  show('loading');
  if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});

  // Remove anything an older version of PairChat saved (it used to keep history).
  await S.clearStore('messages');
  await S.clearStore('outbox');
  await S.del('role', 'secret', 'identity', 'peerRaw', 'chatKey', 'peerNick', 'peerNickTs', 'verified',
    'clearedAt', 'lastTime', 'seen', 'tombstones');

  await S.del('nickname'); // nicknames are no longer used
  await sayGoodbyeToLastChat();

  const invite = parseInvite(location.hash.slice(1));
  if (location.hash) history.replaceState(null, '', location.pathname + location.search);

  await newCode();
  if (invite) await joinChat(invite);
}

/** If the app was closed without saying goodbye, tell the old partner now. */
async function sayGoodbyeToLastChat() {
  const last = await S.get('lastChat');
  if (!last) return;
  try {
    await R.publish(last.topic, await byeBody(last));
  } catch {
    // Offline: the partner's chat ends anyway when they close their app.
  }
  await S.del('lastChat');
}

async function byeBody({ topic, chatKey, role }) {
  const ev = { k: 'bye', id: C.randomId(), from: role, ts: Date.now() };
  const sealed = await C.seal(chatKey, C.utf8.encode(JSON.stringify(ev)), aadEvent(topic));
  return 'pc1.' + C.b64uEncode(sealed);
}

function show(name) {
  for (const s of SCREENS) $('screen-' + s).hidden = s !== name;
}

function fatal(message) {
  $('error-text').textContent = message;
  show('error');
}

// ───────────────────────────── codes / joining ─────────────────────────────

/** Code = base64url(secret[32] + public key[65]); accepts a code or a full link. */
function parseInvite(text) {
  if (!text) return null;
  const m = text.trim().match(/(?:join=)?([A-Za-z0-9_-]{125,135})/);
  if (!m) return null;
  try {
    const bytes = C.b64uDecode(m[1]);
    if (bytes.length !== 97 || bytes[32] !== 4) return null;
    return { secret: bytes.slice(0, 32), pub: bytes.slice(32), code: m[1] };
  } catch {
    return null;
  }
}

const isStandalone = () => matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;
const isIOS = () => /iPad|iPhone|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);

/** Ends whatever session is running (no goodbye) and clears it from memory. */
function dropSession() {
  st.ended = true;
  Call.reset(); // a call can't outlive its chat
  st.sub?.close();
  clearTimeout(st.ackTimer);
  clearTimeout(st.flushTimer);
  clearTimeout(st.pingTimer);
  for (const url of st.urls.values()) URL.revokeObjectURL(url);
  st = freshSession();
  $('msg-list').replaceChildren();
}

/** Make a brand-new chat code and wait for the partner. */
async function newCode() {
  dropSession();
  const secret = C.randomBytes(32);
  Object.assign(st, { role: 'A', secret, identity: await C.generateIdentity(), topic: await C.topicFor(secret) });
  $('invite-code').textContent = inviteCode();
  $('setup-code').value = '';
  $('install-hint').textContent = installHint();
  show('waiting');
  startRelay();
}

function installHint() {
  if (isStandalone()) return '';
  return isIOS()
    ? 'Tip for iPhone: tap Share → “Add to Home Screen”, then open PairChat from your Home Screen (needed for notifications).'
    : 'Tip: open the browser menu ⋮ → “Add to Home screen” to get PairChat as an app icon.';
}

async function joinChat(invite) {
  if (!invite) { toast('That code doesn’t look right. Copy it again completely.'); return; }
  if (st.role === 'A' && C.bytesEqual(invite.secret, st.secret)) { toast('That’s your own code. Send it to your partner.'); return; }
  try {
    const identity = await C.generateIdentity();
    const chatKey = await C.deriveChatKey(identity.privateKey, invite.pub, invite.secret);
    const topic = await C.topicFor(invite.secret);
    dropSession();
    Object.assign(st, { role: 'B', secret: invite.secret, identity, peerRaw: invite.pub, chatKey, topic });
    // "Hello": my public key + an encrypted proof. Only the holder of the code can check it.
    const sealed = await C.seal(chatKey, C.utf8.encode(JSON.stringify({ ts: Date.now() })), aadHello(topic));
    const body = 'pc1h.' + C.b64uEncode(identity.publicRaw) + '.' + C.b64uEncode(sealed);
    st.outbox.set('hello', { id: 'hello', kind: 'hello', body, ts: 0, sentAt: 0 });
    await rememberForGoodbye();
    enterChat();
    startRelay();
    onConnected();
  } catch (e) {
    console.error(e);
    toast('Could not join: ' + (e.message || e));
  }
}

const inviteCode = () => C.b64uEncode(new Uint8Array([...st.secret, ...st.identity.publicRaw]));
const inviteLink = () => location.origin + location.pathname + '#join=' + inviteCode();

async function shareInvite() {
  const url = inviteLink();
  if (navigator.share) {
    try {
      await navigator.share({ title: 'PairChat', text: 'Chat with me on PairChat:', url });
      return;
    } catch (e) {
      if (e.name === 'AbortError') return;
    }
  }
  copyText(url, 'Link copied. Paste it in a message to your partner.');
}

async function copyText(text, message = 'Copied') {
  try {
    await navigator.clipboard.writeText(text);
    toast(message);
  } catch {
    toast('Could not copy. Press and hold the text to copy it.');
  }
}

/** Kept only so a goodbye can be sent if the phone kills the app. Deleted when the chat ends. */
async function rememberForGoodbye() {
  st.byeBody = await byeBody(st); // prepared now, so closing the app can send it instantly
  await S.set('lastChat', { topic: st.topic, chatKey: st.chatKey, role: st.role });
}

// ───────────────────────────── ending a chat ─────────────────────────────

/** End the chat: erase everything, optionally tell the partner, and make a new code. */
async function endChat(message, tellPartner) {
  if (st.ended) return;
  const s = st;
  if (tellPartner && s.chatKey) {
    try { await R.publish(s.topic, await byeBody(s)); } catch { /* their chat ends when they close the app */ }
  }
  if (s.pushSub) await P.setTopics(s.pushSub, []).catch(() => {});
  await S.del('lastChat');
  await newCode();
  if (message) toast(message);
}

// Closing the app: say goodbye right away (best effort; also retried at next start).
window.addEventListener('pagehide', (e) => {
  if (e.persisted || !st.byeBody) return;
  R.publish(st.topic, st.byeBody, true).catch(() => {});
  if (st.pushSub) P.setTopics(st.pushSub, [], true).catch(() => {});
});

// ───────────────────────────── relay connection ─────────────────────────────

function startRelay() {
  const s = st;
  s.sub = R.subscribe(
    s.topic,
    () => (s.lastTime ? String(s.lastTime - 120) : 'all'),
    (m) => { s.queue = s.queue.then(() => (s === st ? handleRelay(m) : null)).catch((e) => console.error(e)); },
    (online) => {
      if (s !== st) return;
      st.online = online;
      updateHeader();
      if (online) flushOutbox();
    },
  );
  flushOutbox();
}

async function handleRelay(m) {
  if (st.seen.has(m.id)) return;
  const body = m.message || '';
  let done = true;
  try {
    if (body.startsWith('pc1h.')) {
      await handleHello(body);
    } else if (st.chatKey) {
      let sealed = null;
      if (body === 'pc1f' && m.attachment?.url) {
        try {
          sealed = await R.download(m.attachment.url);
        } catch (e) {
          if (!e.status || e.status >= 500) done = false; // network trouble: try again later
        }
      } else if (body.startsWith('pc1.')) {
        sealed = C.b64uDecode(body.slice(4));
      }
      if (sealed) {
        let ev = null;
        try { ev = JSON.parse(C.utf8.decode(await C.open(st.chatKey, sealed, aadEvent(st.topic)))); } catch { /* not for us */ }
        if (ev && ev.from !== st.role) await applyEvent(ev);
      }
    }
  } finally {
    if (done) {
      st.seen.add(m.id);
      if (m.time > st.lastTime) st.lastTime = m.time;
    }
  }
}

/** The code's owner receives the partner's hello → connected. */
async function handleHello(body) {
  if (st.role !== 'A') return;
  const [, pubStr, sealedStr] = body.split('.');
  let pub;
  let key;
  try {
    pub = C.b64uDecode(pubStr);
    if (st.peerRaw) {
      if (C.bytesEqual(pub, st.peerRaw)) queueAck('hello'); // partner didn't get our ack yet
      else await rejectThirdPhone(pub); // only 2 phones per chat
      return;
    }
    key = await C.deriveChatKey(st.identity.privateKey, pub, st.secret);
    JSON.parse(C.utf8.decode(await C.open(key, C.b64uDecode(sealedStr), aadHello(st.topic))));
  } catch {
    return; // not a valid hello for this code
  }
  Object.assign(st, { peerRaw: pub, chatKey: key });
  await rememberForGoodbye();
  enterChat();
  toast('Connected with your partner 🎉');
  queueAck('hello');
  onConnected();
}

/** A third phone tried to join a chat that already has two people: tell it "full". */
async function rejectThirdPhone(pub) {
  try {
    // Encrypted with a key only that third phone can work out, so the real partner ignores it.
    const key = await C.deriveChatKey(st.identity.privateKey, pub, st.secret);
    const ev = { k: 'full', id: C.randomId(), from: 'A', ts: Date.now() };
    const sealed = await C.seal(key, C.utf8.encode(JSON.stringify(ev)), aadEvent(st.topic));
    await R.publish(st.topic, 'pc1.' + C.b64uEncode(sealed));
  } catch {
    // It stays stuck "waiting" and still can't read or send anything.
  }
}

// ───────────────────────────── events ─────────────────────────────

async function applyEvent(ev) {
  switch (ev.k) {
    case 'msg':
    case 'img': {
      queueAck(ev.id);
      if (st.tombstones.has(ev.id) || ev.ts <= st.clearedAt || st.messages.some((x) => x.id === ev.id)) return;
      const rec = { id: ev.id, mine: false, ts: ev.ts, type: ev.k === 'img' ? 'image' : 'text' };
      if (ev.k === 'msg') rec.text = String(ev.text); else rec.image = C.b64uDecode(ev.data);
      addMessage(rec);
      if (document.hidden) P.showLocal('PairChat', rec.type === 'image' ? '📷 Photo' : '💬 New message').catch(() => {});
      return;
    }
    case 'del':
      queueAck(ev.id);
      deleteLocal(ev.target);
      return;
    case 'clear':
      queueAck(ev.id);
      clearLocal(ev.ts);
      return;
    case 'ack':
      for (const id of ev.ids || []) {
        st.acked.add(id);
        st.outbox.delete(id);
        setStatus(id, 'delivered');
      }
      updateHeader();
      return;
    case 'prefs':
      queueAck(ev.id);
      st.peerNotify = !!ev.notify;
      return;
    case 'call':
    case 'ringing':
    case 'answer':
    case 'ice':
    case 'hangup':
      await Call.handle(ev);
      return;
    case 'full':
      if (st.role !== 'B' || !st.outbox.has('hello')) return; // only before we got in
      await S.del('lastChat');
      await newCode();
      toast('That chat is already full (2 people are connected). Ask for a new code.');
      return;
    case 'bye':
    case 'unpair':
      await endChat('Your partner left. The conversation was erased.', false);
      return;
    default:
  }
}

function queueAck(id) {
  st.pendingAcks.add(id);
  clearTimeout(st.ackTimer);
  st.ackTimer = setTimeout(sendAcks, 2000);
}

async function sendAcks() {
  const ids = [...st.pendingAcks].slice(0, 100);
  ids.forEach((id) => st.pendingAcks.delete(id));
  if (!ids.length || !st.chatKey) return;
  try {
    await transmit(await sealEvent({ k: 'ack', id: C.randomId(), from: st.role, ts: Date.now(), ids }));
  } catch {
    // Not a problem: the partner sends the item again, and we confirm it then.
  }
  if (st.pendingAcks.size) queueAck([...st.pendingAcks][0]);
}

/** Encrypt an event (small → text message, big → file). */
async function sealEvent(ev) {
  const sealed = await C.seal(st.chatKey, C.utf8.encode(JSON.stringify(ev)), aadEvent(st.topic));
  const body = 'pc1.' + C.b64uEncode(sealed);
  const item = { id: ev.id, kind: ev.k, ts: ev.ts, sentAt: 0 };
  if (body.length <= 3900) item.body = body; else item.file = sealed;
  return item;
}

function transmit(item) {
  return item.file ? R.publishFile(st.topic, 'pc1f', item.file) : R.publish(st.topic, item.body);
}

/** Reliable send: kept (in memory) until the other phone confirms it. */
async function queueEvent(ev) {
  st.outbox.set(ev.id, await sealEvent(ev));
  flushOutbox();
}

async function flushOutbox() {
  const s = st;
  if (!s.topic || s.ended) return;
  if (s.flushing) { s.flushAgain = true; return; }
  s.flushing = true;
  s.flushAgain = false;
  clearTimeout(s.flushTimer);
  let retry = false;
  try {
    const items = [...s.outbox.values()].sort((a, b) => a.ts - b.ts);
    for (const it of items) {
      if (s.ended) break;
      const wait = it.file ? RESEND_FILE_AFTER : RESEND_TEXT_AFTER;
      if (it.sentAt && Date.now() - it.sentAt < wait) continue;
      try {
        await transmit(it);
      } catch (e) {
        if (e.code === 'limit') toast(e.message);
        retry = true;
        break;
      }
      it.sentAt = Date.now();
      setStatus(it.id, 'sent');
    }
  } finally {
    s.flushing = false;
  }
  if (s.ended) return;
  if (retry) s.flushTimer = setTimeout(flushOutbox, 20_000);
  if (s.flushAgain) flushOutbox();
  updateHeader();
}

// ───────────────────────────── notifications ─────────────────────────────

/** Called once both phones are connected. */
async function onConnected() {
  const s = st;
  const peerRole = s.role === 'A' ? 'B' : 'A';
  s.myNotifyTopic = await C.notifyTopicFor(s.secret, s.role);
  s.peerNotifyTopic = await C.notifyTopicFor(s.secret, peerRole);
  try {
    const sub = await P.current();
    if (sub && s === st) await activateNotifications(sub);
  } catch (e) {
    console.warn('Notifications not available', e);
  }
  updateNotifyUi();
}

async function activateNotifications(sub) {
  await P.setTopics(sub, [st.myNotifyTopic]);
  Object.assign(st, { pushSub: sub, notifyOn: true });
  await queueEvent({ k: 'prefs', id: C.randomId(), from: st.role, ts: Date.now(), notify: true });
  updateNotifyUi();
}

async function turnOnNotifications() {
  if (!P.supported()) {
    toast(isIOS() && !isStandalone()
      ? 'On iPhone, first add PairChat to your Home Screen (Share → Add to Home Screen) and open it from there.'
      : 'This browser can’t show notifications.');
    return;
  }
  try {
    const sub = await P.enable();
    if (st.myNotifyTopic) await activateNotifications(sub);
    toast('🔔 Notifications are on');
  } catch (e) {
    console.error(e);
    toast(e.code === 'denied'
      ? 'Notifications are blocked. Allow them for PairChat in your phone’s Settings, then try again.'
      : 'Could not turn on notifications: ' + (e.message || e));
  }
  updateNotifyUi();
}

async function updateNotifyUi() {
  const banner = $('notify-banner');
  const item = document.querySelector('[data-action=notify]');
  const hideBanner = await S.get('hideNotifyBanner');
  item.hidden = st.notifyOn;
  let text = null;
  if (!st.notifyOn && !hideBanner && st.chatKey) {
    if (P.supported() && Notification.permission !== 'denied') text = '🔔 Get a notification when a message arrives';
    else if (!P.supported() && isIOS() && !isStandalone()) text = '🔔 For notifications on iPhone: Share → “Add to Home Screen”, then open PairChat from there.';
  }
  banner.hidden = !text;
  if (text) {
    $('notify-text').textContent = text;
    $('btn-notify').hidden = !P.supported();
  }
}

/** If the partner hasn't confirmed our message soon, they're away: wake their phone. */
function schedulePing(kind) {
  const s = st;
  clearTimeout(s.pingTimer);
  s.pingTimer = setTimeout(() => sendPing(s, kind), PING_AFTER);
}

async function sendPing(s, kind) {
  if (s !== st || s.ended || !s.peerNotify || !s.peerNotifyTopic) return;
  if (!s.messages.some((m) => m.mine && m.type !== 'call' && m.status !== 'delivered')) return;
  if (Date.now() - s.lastPing < PING_GAP) return;
  s.lastPing = Date.now();
  try {
    const info = { kind };
    const sealed = await C.seal(s.chatKey, C.utf8.encode(JSON.stringify(info)), aadNotify(s.topic));
    await R.publish(s.peerNotifyTopic, 'pc1n.' + C.b64uEncode(sealed));
  } catch {
    // Not critical: the message itself is still waiting for them.
  }
}

/** Incoming call: wake the partner's phone right away (once per call). */
async function pingCall() {
  const s = st;
  if (s.ended || !s.peerNotify || !s.peerNotifyTopic) return;
  try {
    const sealed = await C.seal(s.chatKey, C.utf8.encode(JSON.stringify({ kind: 'call' })), aadNotify(s.topic));
    await R.publish(s.peerNotifyTopic, 'pc1n.' + C.b64uEncode(sealed));
  } catch {
    // The call still rings if their app is open.
  }
}

// ───────────────────────────── voice calls ─────────────────────────────

/** Call set-up messages go through the same end-to-end encrypted channel as chat messages. */
async function sendCallEvent(ev) {
  const s = st;
  if (!s.chatKey || s.ended) throw new Error('Not connected');
  const item = await sealEvent({ ...ev, id: C.randomId(), from: s.role, ts: Date.now() });
  if (s !== st) throw new Error('Chat ended');
  await transmit(item);
}

function startCall() {
  if (Call.inCall()) { Call.showScreen(); return; }
  if (!st.chatKey || st.outbox.has('hello')) { toast('Wait until your partner is connected.'); return; }
  Call.start();
}

// ───────────────────────────── chat screen ─────────────────────────────

function enterChat() {
  st.stick = true;
  show('chat');
  updateHeader();
  render();
}

function updateHeader() {
  if (!st.chatKey) return;
  const waitingForPartner = st.role === 'B' && st.outbox.has('hello');
  const name = 'Partner';
  $('peer-name').textContent = name;
  let status;
  if (!st.online) status = 'Connecting…';
  else if (waitingForPartner) status = 'Waiting for your partner to connect…';
  else status = st.verified ? '✅ Verified · end-to-end encrypted' : '🔒 End-to-end encrypted · tap to verify';
  $('peer-status').textContent = status;
  $('btn-call').disabled = waitingForPartner;
  document.title = `${name} · PairChat`;
}

function setStatus(id, status) {
  const rec = st.messages.find((x) => x.id === id && x.mine);
  if (!rec) return;
  const order = { pending: 0, sent: 1, delivered: 2 };
  if (order[status] <= order[rec.status]) return;
  rec.status = status;
  render();
}

function addMessage(rec) {
  st.messages.push(rec);
  st.messages.sort((a, b) => a.ts - b.ts);
  if (rec.mine) st.stick = true;
  render();
}

function pictureUrl(rec) {
  let url = st.urls.get(rec.id);
  if (!url) {
    url = URL.createObjectURL(new Blob([rec.image], { type: 'image/jpeg' }));
    st.urls.set(rec.id, url);
  }
  return url;
}

function dayLabel(d) {
  const today = new Date();
  const yesterday = new Date(today);
  yesterday.setDate(today.getDate() - 1);
  if (d.toDateString() === today.toDateString()) return 'Today';
  if (d.toDateString() === yesterday.toDateString()) return 'Yesterday';
  return d.toLocaleDateString(undefined, { day: 'numeric', month: 'long', year: 'numeric' });
}

function appendLinkified(el, text) {
  const re = /\bhttps?:\/\/[^\s<>"]+/gi;
  let i = 0;
  let m;
  while ((m = re.exec(text))) {
    el.append(text.slice(i, m.index));
    const a = document.createElement('a');
    a.href = m[0];
    a.textContent = m[0];
    a.target = '_blank';
    a.rel = 'noopener noreferrer';
    el.append(a);
    i = m.index + m[0].length;
  }
  el.append(text.slice(i));
}

function render() {
  const box = $('messages');
  const stick = st.stick || box.scrollHeight - box.scrollTop - box.clientHeight < 150;
  st.stick = false;
  const frag = document.createDocumentFragment();
  let lastDay = null;
  let lastMine = null;

  if (!st.messages.length) {
    const e = document.createElement('div');
    e.className = 'empty-chat';
    e.textContent = 'No messages yet. Say hi 👋';
    frag.append(e);
  }

  for (const m of st.messages) {
    const date = new Date(m.ts);
    const day = date.toDateString();
    if (day !== lastDay) {
      const chip = document.createElement('div');
      chip.className = 'date-chip';
      chip.textContent = dayLabel(date);
      frag.append(chip);
      lastDay = day;
      lastMine = null;
    }
    const el = document.createElement('div');
    el.className = `msg ${m.mine ? 'out' : 'in'}${m.mine !== lastMine ? ' tail' : ''}`;
    el.dataset.id = m.id;
    lastMine = m.mine;

    if (m.type === 'call') {
      el.classList.add('call-log');
      const t = document.createElement('span');
      t.className = 'text';
      t.textContent = m.text;
      el.append(t);
    } else if (m.type === 'text') {
      const t = document.createElement('span');
      t.className = 'text';
      appendLinkified(t, m.text);
      el.append(t);
    } else {
      el.classList.add('image');
      const img = document.createElement('img');
      img.src = pictureUrl(m);
      img.alt = 'Picture';
      img.draggable = false;
      if (stick) img.addEventListener('load', () => { box.scrollTop = box.scrollHeight; }, { once: true });
      el.append(img);
    }

    const meta = document.createElement('span');
    meta.className = 'meta';
    meta.textContent = date.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });
    if (m.mine && m.type !== 'call') {
      const icon = { pending: ICON_CLOCK, sent: ICON_SENT, delivered: ICON_DELIVERED }[m.status] || ICON_CLOCK;
      meta.insertAdjacentHTML('beforeend', icon);
    }
    el.append(meta);
    frag.append(el);
  }

  $('msg-list').replaceChildren(frag);
  if (stick) box.scrollTop = box.scrollHeight;
}

// ───────────────────────────── sending ─────────────────────────────

async function sendMessage(type, payload) {
  const ev = { id: C.randomId(), from: st.role, ts: Date.now() };
  const rec = { id: ev.id, mine: true, ts: ev.ts, type, status: 'pending' };
  if (type === 'text') { ev.k = 'msg'; ev.text = payload; rec.text = payload; }
  else { ev.k = 'img'; ev.data = C.b64uEncode(payload); rec.image = payload; }
  addMessage(rec);
  await queueEvent(ev);
  schedulePing(type);
}

async function sendText() {
  const ta = $('text-input');
  const text = ta.value.trim();
  if (!text || !st.chatKey) return;
  ta.value = '';
  autoGrow();
  try {
    await sendMessage('text', text);
  } catch (e) {
    console.error(e);
    toast('Message could not be sent.');
  }
}

async function sendPicture(file) {
  if (!file || !st.chatKey) return;
  try {
    const blob = await compressImage(file);
    await sendMessage('image', new Uint8Array(await blob.arrayBuffer()));
  } catch (e) {
    console.error(e);
    toast('Could not send this picture.');
  }
}

async function loadImage(file) {
  try {
    return await createImageBitmap(file, { imageOrientation: 'from-image' });
  } catch {
    const url = URL.createObjectURL(file);
    try {
      const img = new Image();
      img.src = url;
      await img.decode();
      return img;
    } finally {
      URL.revokeObjectURL(url);
    }
  }
}

/** Resize + re-encode as JPEG (this also removes location/EXIF data). */
async function compressImage(file) {
  const src = await loadImage(file);
  const sw = src.naturalWidth || src.width;
  const sh = src.naturalHeight || src.height;
  let maxDim = 1600;
  let quality = 0.8;
  for (let attempt = 0; attempt < 12; attempt++) {
    const scale = Math.min(1, maxDim / Math.max(sw, sh));
    const w = Math.max(1, Math.round(sw * scale));
    const h = Math.max(1, Math.round(sh * scale));
    const canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, w, h);
    ctx.drawImage(src, 0, 0, w, h);
    const blob = await new Promise((r) => canvas.toBlob(r, 'image/jpeg', quality));
    if (blob && blob.size <= MAX_IMAGE_BYTES) return blob;
    if (quality > 0.6) quality -= 0.1; else maxDim = Math.round(maxDim * 0.8);
  }
  throw new Error('Picture too large');
}

// ───────────────────────────── delete / clear ─────────────────────────────

function deleteLocal(id) {
  st.tombstones.add(id);
  st.outbox.delete(id);
  const url = st.urls.get(id);
  if (url) { URL.revokeObjectURL(url); st.urls.delete(id); }
  st.messages = st.messages.filter((x) => x.id !== id);
  render();
}

function clearLocal(ts) {
  st.clearedAt = Math.max(st.clearedAt, ts);
  for (const it of st.outbox.values()) {
    if (['msg', 'img', 'del'].includes(it.kind) && it.ts <= ts) st.outbox.delete(it.id);
  }
  for (const g of st.messages.filter((x) => x.ts <= ts)) {
    const url = st.urls.get(g.id);
    if (url) { URL.revokeObjectURL(url); st.urls.delete(g.id); }
  }
  st.messages = st.messages.filter((x) => x.ts > ts);
  render();
}

async function deleteMessage(id) {
  const ok = await dialog({
    title: 'Delete message?',
    body: 'It will be deleted from both phones.',
    okText: 'Delete for everyone',
    danger: true,
  });
  if (!ok) return;
  deleteLocal(id);
  await queueEvent({ k: 'del', id: C.randomId(), from: st.role, ts: Date.now(), target: id });
}

async function clearChat() {
  const ok = await dialog({
    title: 'Clear chat?',
    body: 'All messages and pictures will be deleted from BOTH phones. You stay connected.',
    okText: 'Clear for both',
    danger: true,
  });
  if (!ok) return;
  const ts = Date.now();
  clearLocal(ts);
  await queueEvent({ k: 'clear', id: C.randomId(), from: st.role, ts });
  toast('Chat cleared');
}

async function disconnect() {
  const ok = await dialog({
    title: 'Disconnect?',
    body: 'The conversation will be erased from both phones, and you’ll get a new chat code.',
    okText: 'Disconnect',
    danger: true,
  });
  if (ok) await endChat('Disconnected. The conversation was erased.', true);
}

// ───────────────────────────── message actions ─────────────────────────────

function openActions(id) {
  const m = st.messages.find((x) => x.id === id);
  if (!m || m.type === 'call' || !$('sheet-backdrop').hidden) return;
  const bubble = document.querySelector(`.msg[data-id="${CSS.escape(id)}"]`);
  bubble?.classList.add('selected');

  const sheet = $('sheet');
  sheet.replaceChildren();
  const close = () => { $('sheet-backdrop').hidden = true; bubble?.classList.remove('selected'); };
  const add = (label, fn, danger) => {
    const b = document.createElement('button');
    b.textContent = label;
    if (danger) b.className = 'danger-text';
    b.onclick = () => { close(); fn?.(); };
    sheet.append(b);
  };

  if (m.type === 'text') add('Copy text', () => copyText(m.text));
  else add('Save / share picture', () => savePicture(m));
  if (m.mine) add('Delete for everyone', () => deleteMessage(id), true);
  add('Cancel');
  $('sheet-backdrop').onclick = (e) => { if (e.target === $('sheet-backdrop')) close(); };
  $('sheet-backdrop').hidden = false;
}

async function savePicture(m) {
  const name = `pairchat-${new Date(m.ts).toISOString().slice(0, 19).replace(/[:T]/g, '-')}.jpg`;
  const file = new File([m.image], name, { type: 'image/jpeg' });
  try {
    if (navigator.canShare?.({ files: [file] })) {
      await navigator.share({ files: [file] });
      return;
    }
  } catch (e) {
    if (e.name === 'AbortError') return;
  }
  const a = document.createElement('a');
  a.href = pictureUrl(m);
  a.download = name;
  a.click();
}

async function showVerify() {
  if (!st.peerRaw) return;
  const code = await C.safetyCode(st.identity.publicRaw, st.peerRaw);
  const body = document.createElement('div');
  const p = document.createElement('p');
  p.textContent = 'Compare these numbers with the ones on your partner’s phone (in person or on a call). If they are the same, nobody can read or change your messages.';
  const grid = document.createElement('div');
  grid.className = 'safety-grid';
  for (const g of code) {
    const s = document.createElement('span');
    s.textContent = g;
    grid.append(s);
  }
  body.append(p, grid);
  const ok = await dialog({
    title: 'Safety code',
    body,
    okText: st.verified ? 'Done' : 'They match',
    cancelText: st.verified ? null : 'Close',
  });
  if (ok && !st.verified) {
    st.verified = true;
    updateHeader();
    toast('Marked as verified');
  }
}

// ───────────────────────────── dark mode ─────────────────────────────

function themeLabel(t) {
  return { auto: 'Auto (follows phone)', dark: 'On', light: 'Off' }[t] || 'Auto (follows phone)';
}

function updateThemeLabels() {
  const label = '🌙 Dark mode: ' + themeLabel(window.pairchatTheme.get());
  $('btn-theme').textContent = label;
  $('theme-item').textContent = label;
}

function cycleTheme() {
  const next = { auto: 'dark', dark: 'light', light: 'auto' }[window.pairchatTheme.get()] || 'auto';
  window.pairchatTheme.set(next);
  updateThemeLabels();
  toast('Dark mode: ' + themeLabel(next));
}

// ───────────────────────────── small UI helpers ─────────────────────────────

let toastTimer;
function toast(text) {
  const t = $('toast');
  t.textContent = text;
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { t.hidden = true; }, 3500);
}

/** Simple modal. Resolves to false (cancel), true (ok) or the typed text (with `input`). */
function dialog({ title, body = '', input = null, okText = 'OK', cancelText = 'Cancel', danger = false }) {
  return new Promise((resolve) => {
    $('dialog-title').textContent = title;
    const b = $('dialog-body');
    b.replaceChildren();
    if (typeof body === 'string') b.textContent = body; else b.append(body);
    const inp = $('dialog-input');
    inp.hidden = input === null;
    if (input !== null) inp.value = input;
    const ok = $('dialog-ok');
    const cancel = $('dialog-cancel');
    ok.textContent = okText;
    ok.classList.toggle('danger', danger);
    cancel.textContent = cancelText || '';
    cancel.hidden = cancelText === null;
    const bd = $('dialog-backdrop');
    bd.hidden = false;
    if (input !== null) setTimeout(() => inp.focus(), 50);
    const done = (v) => {
      bd.hidden = true;
      ok.onclick = cancel.onclick = bd.onclick = inp.onkeydown = null;
      resolve(v);
    };
    ok.onclick = () => done(input !== null ? inp.value : true);
    cancel.onclick = () => done(false);
    bd.onclick = (e) => { if (e.target === bd) done(false); };
    inp.onkeydown = (e) => { if (e.key === 'Enter') ok.onclick(); };
  });
}

function autoGrow() {
  const ta = $('text-input');
  ta.style.height = 'auto';
  ta.style.height = Math.min(ta.scrollHeight, 130) + 'px';
}

function wireUi() {
  $('btn-retry').onclick = () => location.reload();

  $('btn-join').onclick = () => joinChat(parseInvite($('setup-code').value));
  $('setup-code').onkeydown = (e) => { if (e.key === 'Enter') $('btn-join').click(); };
  $('btn-share').onclick = shareInvite;
  $('btn-copy').onclick = () => copyText(inviteLink(), 'Link copied. Paste it in a message to your partner.');

  Call.setup({
    send: sendCallEvent,
    role: () => st.role,
    toast,
    log: ({ mine, text }) => addMessage({ id: C.randomId(), mine, ts: Date.now(), type: 'call', text }),
    notify: pingCall,
    local: (text) => P.showLocal('PairChat', text).catch(() => {}),
  });
  $('btn-call').onclick = startCall;
  $('btn-menu').onclick = () => { $('menu-backdrop').hidden = false; };
  $('btn-peer').onclick = showVerify;
  $('menu-backdrop').onclick = (e) => {
    const action = e.target.closest('button')?.dataset.action;
    $('menu-backdrop').hidden = true;
    if (action === 'verify') showVerify();
    else if (action === 'clear') clearChat();
    else if (action === 'unpair') disconnect();
    else if (action === 'notify') turnOnNotifications();
    else if (action === 'theme') cycleTheme();
  };
  $('btn-theme').onclick = cycleTheme;
  updateThemeLabels();
  $('btn-notify').onclick = turnOnNotifications;
  $('btn-notify-close').onclick = async () => { await S.set('hideNotifyBanner', true); updateNotifyUi(); };

  const ta = $('text-input');
  ta.addEventListener('input', autoGrow);
  ta.addEventListener('keydown', (e) => {
    // On computers Enter sends (Shift+Enter = new line). On phones Enter adds a new line, like WhatsApp.
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && matchMedia('(pointer: fine)').matches) {
      e.preventDefault();
      sendText();
    }
  });
  $('btn-send').addEventListener('pointerdown', (e) => e.preventDefault()); // keep the keyboard open
  $('btn-send').onclick = sendText;
  $('btn-attach').onclick = () => $('file-input').click();
  $('file-input').onchange = (e) => {
    const f = e.target.files[0];
    e.target.value = '';
    sendPicture(f);
  };

  // Long-press (phones) or right-click (computers) on a bubble opens its actions.
  const list = $('msg-list');
  let timer = null;
  let start = null;
  let longPressed = false;
  const cancelPress = () => { clearTimeout(timer); timer = null; };
  list.addEventListener('pointerdown', (e) => {
    const bubble = e.target.closest('.msg');
    if (!bubble) return;
    longPressed = false;
    start = { x: e.clientX, y: e.clientY };
    cancelPress();
    timer = setTimeout(() => { longPressed = true; openActions(bubble.dataset.id); }, 450);
  });
  list.addEventListener('pointermove', (e) => {
    if (timer && Math.hypot(e.clientX - start.x, e.clientY - start.y) > 10) cancelPress();
  });
  ['pointerup', 'pointercancel', 'pointerleave'].forEach((t) => list.addEventListener(t, cancelPress));
  list.addEventListener('contextmenu', (e) => {
    const bubble = e.target.closest('.msg');
    if (!bubble) return;
    e.preventDefault();
    cancelPress();
    openActions(bubble.dataset.id);
  });
  list.addEventListener('click', (e) => {
    if (longPressed) { longPressed = false; return; }
    const img = e.target.closest('.msg.image img');
    if (img) { $('viewer-img').src = img.src; $('viewer').hidden = false; }
  });
  $('viewer').onclick = () => { $('viewer').hidden = true; };

  // Switching to another app for a moment does NOT end the chat; reconnect when back.
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) { hiddenAt = Date.now(); return; }
    if (st.sub && (!st.online || Date.now() - hiddenAt > 30_000)) st.sub.restart();
    flushOutbox();
  });
  window.addEventListener('online', () => { st.sub?.restart(); flushOutbox(); });
  setInterval(() => { if (!document.hidden) flushOutbox(); }, 60_000);
}
