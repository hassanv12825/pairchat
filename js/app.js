import * as C from './crypto.js';
import * as S from './store.js';
import * as R from './relay.js';

const $ = (id) => document.getElementById(id);
const SCREENS = ['loading', 'error', 'setup', 'waiting', 'chat'];
const HOUR = 3600_000;
const MAX_IMAGE_BYTES = 500_000;
// The relay keeps text for 12 h and pictures for 3 h. Anything the other phone hasn't
// confirmed by then is sent again (when this phone opens PairChat).
const RESEND_TEXT_AFTER = 11 * HOUR;
const RESEND_FILE_AFTER = 2.5 * HOUR;

const st = {
  role: null,            // 'A' = created the chat, 'B' = joined it
  secret: null, topic: null, identity: null, peerRaw: null, chatKey: null,
  myNick: '', peerNick: '', peerNickTs: 0, verified: false, clearedAt: 0,
  messages: [],          // history (sorted by time)
  urls: new Map(),       // message id -> picture object URL
  tombstones: new Set(), // ids of deleted messages (so a late copy is ignored)
  seen: new Set(), seenList: [], lastTime: 0,
  acked: new Set(), pendingAcks: new Set(), ackTimer: null,
  sub: null, online: false, queue: Promise.resolve(),
  flushing: false, flushAgain: false, flushTimer: null, waitingForPartner: false,
  hiddenAt: 0, stick: true,
};

const ICON_CLOCK = '<svg class="tick pending" viewBox="0 0 16 16"><path fill="currentColor" d="M8 1.5a6.5 6.5 0 1 0 0 13 6.5 6.5 0 0 0 0-13zm0 1.4a5.1 5.1 0 1 1 0 10.2A5.1 5.1 0 0 1 8 2.9zM7.3 4.5v4l3.2 1.9.7-1.1-2.5-1.5V4.5z"/></svg>';
const ICON_SENT = '<svg class="tick" viewBox="0 0 14 11"><path fill="none" stroke="currentColor" stroke-width="1.7" d="M1.5 6l3.5 3.5L12.5 2"/></svg>';
const ICON_DELIVERED = '<svg class="tick delivered" viewBox="0 0 20 11"><path fill="none" stroke="currentColor" stroke-width="1.7" d="M1 6l3.5 3.5L11 2M8.2 8.7l.8.8L16.5 2"/></svg>';

const aadEvent = () => `pairchat|v2|event|${st.topic}`;
const aadHello = () => `pairchat|v2|hello|${st.topic}`;

// ───────────────────────────── start-up ─────────────────────────────

wireUi();
init().catch((e) => { console.error(e); fatal('PairChat could not start: ' + (e.message || e)); });

async function init() {
  show('loading');
  if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});
  navigator.storage?.persist?.().catch(() => {});

  const keys = ['nickname', 'role', 'secret', 'identity', 'peerRaw', 'chatKey', 'peerNick', 'peerNickTs',
    'verified', 'clearedAt', 'lastTime', 'seen', 'tombstones'];
  const v = Object.fromEntries(await Promise.all(keys.map(async (k) => [k, await S.get(k)])));
  Object.assign(st, {
    myNick: v.nickname || '', role: v.role || null, secret: v.secret || null, identity: v.identity || null,
    peerRaw: v.peerRaw || null, chatKey: v.chatKey || null, peerNick: v.peerNick || '',
    peerNickTs: v.peerNickTs || 0, verified: !!v.verified, clearedAt: v.clearedAt || 0, lastTime: v.lastTime || 0,
    seenList: v.seen || [], tombstones: new Set(v.tombstones || []),
  });
  st.seen = new Set(st.seenList);

  const invite = parseInvite(location.hash.slice(1));
  if (location.hash) history.replaceState(null, '', location.pathname + location.search);

  if (!st.role) return showSetup(invite);
  if (invite && C.b64uEncode(invite.secret) !== C.b64uEncode(st.secret)) {
    toast('This phone is already paired. Unpair first to join a different chat.');
  }
  st.topic = await C.topicFor(st.secret);
  if (st.chatKey) await enterChat(); else showWaiting();
  startRelay();
}

function show(name) {
  for (const s of SCREENS) $('screen-' + s).hidden = s !== name;
}

function fatal(message) {
  $('error-text').textContent = message;
  show('error');
}

// ───────────────────────────── setup / pairing ─────────────────────────────

/** Invite = base64url(secret[32] + partner public key[65]); accepts a code or a full link. */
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

function showSetup(invite) {
  $('setup-nick').value = st.myNick;
  $('setup-code').value = invite ? invite.code : '';
  let hint = '';
  if (!isStandalone()) {
    hint = isIOS()
      ? 'Tip for iPhone: first tap Share → “Add to Home Screen”, then open PairChat from your Home Screen and continue there.'
      : 'Tip: open the browser menu ⋮ → “Add to Home screen” to get PairChat as an app icon.';
  }
  $('install-hint').textContent = hint;
  show('setup');
}

function readNick() {
  const input = $('setup-nick');
  const n = input.value.trim().replace(/\s+/g, ' ').slice(0, 30);
  if (!n) { toast('Please type a nickname first'); input.focus(); return null; }
  return n;
}

async function busy(fn) {
  const buttons = [$('btn-create'), $('btn-join')];
  buttons.forEach((b) => { b.disabled = true; });
  try {
    await fn();
  } catch (e) {
    console.error(e);
    toast('Something went wrong: ' + (e.message || e));
  } finally {
    buttons.forEach((b) => { b.disabled = false; });
  }
}

async function createChat() {
  const nick = readNick();
  if (!nick) return;
  await busy(async () => {
    const secret = C.randomBytes(32);
    const identity = await C.generateIdentity();
    Object.assign(st, { role: 'A', secret, identity, myNick: nick, topic: await C.topicFor(secret) });
    await saveKv({ nickname: nick, role: 'A', secret, identity });
    showWaiting();
    startRelay();
  });
}

async function joinChat() {
  const nick = readNick();
  if (!nick) return;
  const invite = parseInvite($('setup-code').value);
  if (!invite) { toast('That invite code doesn’t look right. Copy it again completely.'); return; }
  await busy(async () => {
    const identity = await C.generateIdentity();
    const chatKey = await C.deriveChatKey(identity.privateKey, invite.pub, invite.secret);
    Object.assign(st, {
      role: 'B', secret: invite.secret, identity, peerRaw: invite.pub, chatKey, myNick: nick,
      topic: await C.topicFor(invite.secret),
    });
    // "Hello": my public key + my nickname (encrypted). Only the holder of the invite can read it.
    const sealed = await C.seal(chatKey, C.utf8.encode(JSON.stringify({ nick, ts: Date.now() })), aadHello());
    const body = 'pc1h.' + C.b64uEncode(identity.publicRaw) + '.' + C.b64uEncode(sealed);
    await S.put('outbox', { id: 'hello', kind: 'hello', body, ts: 0, sentAt: 0 });
    await saveKv({ nickname: nick, role: 'B', secret: invite.secret, identity, peerRaw: invite.pub, chatKey });
    await enterChat();
    startRelay();
  });
}

function saveKv(obj) {
  return Promise.all(Object.entries(obj).map(([k, val]) => S.set(k, val)));
}

const inviteCode = () => C.b64uEncode(new Uint8Array([...st.secret, ...st.identity.publicRaw]));
const inviteLink = () => location.origin + location.pathname + '#join=' + inviteCode();

function showWaiting() {
  $('invite-code').textContent = inviteCode();
  show('waiting');
}

async function shareInvite() {
  const url = inviteLink();
  if (navigator.share) {
    try {
      await navigator.share({ title: 'PairChat invite', text: 'Join my private PairChat:', url });
      return;
    } catch (e) {
      if (e.name === 'AbortError') return;
    }
  }
  copyText(url, 'Invite link copied. Paste it in a message to the other phone.');
}

async function copyText(text, message = 'Copied') {
  try {
    await navigator.clipboard.writeText(text);
    toast(message);
  } catch {
    toast('Could not copy. Press and hold the text to copy it.');
  }
}

// ───────────────────────────── relay connection ─────────────────────────────

function startRelay() {
  st.sub?.close();
  st.sub = R.subscribe(
    st.topic,
    () => (st.lastTime ? String(st.lastTime - 120) : 'all'),
    (m) => { st.queue = st.queue.then(() => handleRelay(m)).catch((e) => console.error(e)); },
    (online) => {
      st.online = online;
      updateHeader();
      if (online) flushOutbox();
    },
  );
  flushOutbox();
}

async function handleRelay(m) {
  if (!st.role || st.seen.has(m.id)) return;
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
        try { ev = JSON.parse(C.utf8.decode(await C.open(st.chatKey, sealed, aadEvent()))); } catch { /* not for us */ }
        if (ev && ev.from !== st.role) await applyEvent(ev);
      }
    }
  } finally {
    if (done) markSeen(m.id, m.time);
  }
}

let seenSaveTimer;
function markSeen(id, time) {
  st.seen.add(id);
  st.seenList.push(id);
  if (st.seenList.length > 3000) st.seenList.splice(0, st.seenList.length - 3000);
  if (time > st.lastTime) st.lastTime = time;
  clearTimeout(seenSaveTimer);
  seenSaveTimer = setTimeout(() => saveKv({ seen: st.seenList, lastTime: st.lastTime }), 500);
}

/** Phone A receives phone B's hello → pairing complete. */
async function handleHello(body) {
  if (st.role !== 'A') return;
  const [, pubStr, sealedStr] = body.split('.');
  let pub;
  let info;
  let key;
  try {
    pub = C.b64uDecode(pubStr);
    if (st.peerRaw) {
      if (C.bytesEqual(pub, st.peerRaw)) queueAck('hello'); // partner didn't get our ack yet
      return; // a third phone can never join
    }
    key = await C.deriveChatKey(st.identity.privateKey, pub, st.secret);
    info = JSON.parse(C.utf8.decode(await C.open(key, C.b64uDecode(sealedStr), aadHello())));
  } catch {
    return; // not a valid hello for this invite
  }
  Object.assign(st, { peerRaw: pub, chatKey: key, peerNick: String(info.nick || '').slice(0, 30), peerNickTs: info.ts || 0 });
  await saveKv({ peerRaw: pub, chatKey: key, peerNick: st.peerNick, peerNickTs: st.peerNickTs });
  await enterChat();
  toast('Paired! 🎉 Tip: compare the safety code (menu ⋮) with your partner.');
  queueAck('hello');
  await sendNickname();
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
      await S.put('messages', rec);
      addMessage(rec);
      return;
    }
    case 'del':
      queueAck(ev.id);
      await deleteLocal(ev.target);
      return;
    case 'clear':
      queueAck(ev.id);
      await clearLocal(ev.ts);
      return;
    case 'nick':
      queueAck(ev.id);
      if (ev.ts > st.peerNickTs) {
        Object.assign(st, { peerNick: String(ev.nick).slice(0, 30), peerNickTs: ev.ts });
        await saveKv({ peerNick: st.peerNick, peerNickTs: st.peerNickTs });
        updateHeader();
      }
      return;
    case 'ack':
      for (const id of ev.ids || []) {
        st.acked.add(id);
        await S.remove('outbox', id);
        await setStatus(id, 'delivered');
      }
      updateHeader();
      return;
    case 'unpair':
      await wipe();
      showSetup(null);
      toast('Your partner unpaired. The chat was deleted.');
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
    // Not a problem: the partner sends the item again later, and we confirm it then.
  }
  if (st.pendingAcks.size) queueAck([...st.pendingAcks][0]);
}

/** Encrypt an event into an outbox item (small → text message, big → file). */
async function sealEvent(ev) {
  const sealed = await C.seal(st.chatKey, C.utf8.encode(JSON.stringify(ev)), aadEvent());
  const body = 'pc1.' + C.b64uEncode(sealed);
  const item = { id: ev.id, kind: ev.k, ts: ev.ts, sentAt: 0 };
  if (body.length <= 3900) item.body = body; else item.file = sealed;
  return item;
}

function transmit(item) {
  return item.file ? R.publishFile(st.topic, 'pc1f', item.file) : R.publish(st.topic, item.body);
}

/** Reliable send: stays in the outbox until the other phone confirms it. */
async function queueEvent(ev) {
  await S.put('outbox', await sealEvent(ev));
  flushOutbox();
}

async function flushOutbox() {
  if (!st.topic) return;
  if (st.flushing) { st.flushAgain = true; return; }
  st.flushing = true;
  st.flushAgain = false;
  clearTimeout(st.flushTimer);
  let retry = false;
  try {
    const items = (await S.all('outbox')).sort((a, b) => a.ts - b.ts);
    for (const it of items) {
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
      if (!st.acked.has(it.id) && await S.getRec('outbox', it.id)) await S.put('outbox', it);
      await setStatus(it.id, 'sent');
    }
  } finally {
    st.flushing = false;
  }
  if (retry) st.flushTimer = setTimeout(flushOutbox, 20_000);
  if (st.flushAgain) flushOutbox();
  updateHeader();
}

// ───────────────────────────── chat screen ─────────────────────────────

async function enterChat() {
  st.messages = (await S.all('messages')).sort((a, b) => a.ts - b.ts);
  st.stick = true;
  show('chat');
  updateHeader();
  render();
}

async function updateHeader() {
  if (!st.chatKey) return;
  const name = st.peerNick || 'Partner';
  $('peer-name').textContent = name;
  $('peer-avatar').textContent = (Array.from(name)[0] || '?').toUpperCase();
  st.waitingForPartner = st.role === 'B' && !!(await S.getRec('outbox', 'hello'));
  let status;
  if (!st.online) status = 'Connecting…';
  else if (st.waitingForPartner) status = 'Waiting for your partner to open PairChat…';
  else status = st.verified ? '✅ Verified · end-to-end encrypted' : '🔒 End-to-end encrypted · tap to verify';
  $('peer-status').textContent = status;
  document.title = `${name} · PairChat`;
}

async function setStatus(id, status) {
  const rec = st.messages.find((x) => x.id === id && x.mine);
  if (!rec) return;
  const order = { pending: 0, sent: 1, delivered: 2 };
  if (order[status] <= order[rec.status]) return;
  rec.status = status;
  await S.put('messages', rec);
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

    if (m.type === 'text') {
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
    if (m.mine) {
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
  await S.put('messages', rec);
  addMessage(rec);
  await queueEvent(ev);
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
    toast('Message could not be saved.');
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

async function sendNickname() {
  const old = (await S.all('outbox')).filter((x) => x.kind === 'nick').map((x) => x.id);
  if (old.length) await S.remove('outbox', ...old);
  await queueEvent({ k: 'nick', id: C.randomId(), from: st.role, ts: Date.now(), nick: st.myNick });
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

// ───────────────────────────── delete / clear / unpair ─────────────────────────────

async function deleteLocal(id) {
  st.tombstones.add(id);
  await S.set('tombstones', [...st.tombstones].slice(-2000));
  await S.remove('messages', id);
  await S.remove('outbox', id);
  const url = st.urls.get(id);
  if (url) { URL.revokeObjectURL(url); st.urls.delete(id); }
  st.messages = st.messages.filter((x) => x.id !== id);
  render();
}

async function clearLocal(ts) {
  st.clearedAt = Math.max(st.clearedAt, ts);
  await S.set('clearedAt', st.clearedAt);
  const gone = st.messages.filter((x) => x.ts <= ts);
  if (gone.length) await S.remove('messages', ...gone.map((x) => x.id));
  const staleOut = (await S.all('outbox')).filter((x) => ['msg', 'img', 'del'].includes(x.kind) && x.ts <= ts);
  if (staleOut.length) await S.remove('outbox', ...staleOut.map((x) => x.id));
  for (const g of gone) {
    const url = st.urls.get(g.id);
    if (url) { URL.revokeObjectURL(url); st.urls.delete(g.id); }
  }
  st.messages = st.messages.filter((x) => x.ts > ts);
  render();
}

/** Remove everything about this chat from this phone (the nickname is kept). */
async function wipe() {
  st.sub?.close();
  st.sub = null;
  clearTimeout(st.ackTimer);
  clearTimeout(st.flushTimer);
  await S.clearStore('messages');
  await S.clearStore('outbox');
  await S.del('role', 'secret', 'identity', 'peerRaw', 'chatKey', 'peerNick', 'peerNickTs', 'verified',
    'clearedAt', 'lastTime', 'seen', 'tombstones');
  for (const url of st.urls.values()) URL.revokeObjectURL(url);
  Object.assign(st, {
    role: null, secret: null, topic: null, identity: null, peerRaw: null, chatKey: null, peerNick: '',
    peerNickTs: 0, verified: false, clearedAt: 0, messages: [], urls: new Map(), tombstones: new Set(),
    seen: new Set(), seenList: [], lastTime: 0, acked: new Set(), pendingAcks: new Set(), online: false,
  });
  $('msg-list').replaceChildren();
}

async function deleteMessage(id) {
  const ok = await dialog({
    title: 'Delete message?',
    body: 'It will be deleted from both phones.',
    okText: 'Delete for everyone',
    danger: true,
  });
  if (!ok) return;
  await deleteLocal(id);
  await queueEvent({ k: 'del', id: C.randomId(), from: st.role, ts: Date.now(), target: id });
}

async function clearChat() {
  const ok = await dialog({
    title: 'Clear chat?',
    body: 'All messages and pictures will be deleted from BOTH phones. This cannot be undone.',
    okText: 'Clear for both',
    danger: true,
  });
  if (!ok) return;
  const ts = Date.now();
  await clearLocal(ts);
  await queueEvent({ k: 'clear', id: C.randomId(), from: st.role, ts });
  toast('Chat cleared');
}

async function unpair(fromWaiting = false) {
  const ok = await dialog(fromWaiting
    ? { title: 'Cancel invite?', body: 'The invite will stop working.', okText: 'Cancel invite', cancelText: 'Keep', danger: true }
    : {
      title: 'Unpair & delete everything?',
      body: 'The whole chat will be deleted from this phone, and your partner’s phone will be told to delete it too. You can pair again afterwards with a new invite.',
      okText: 'Delete everything',
      danger: true,
    });
  if (!ok) return;
  if (st.chatKey) {
    try {
      await transmit(await sealEvent({ k: 'unpair', id: C.randomId(), from: st.role, ts: Date.now() }));
    } catch { /* partner will simply stop receiving */ }
  }
  await wipe();
  showSetup(null);
  toast(fromWaiting ? 'Invite cancelled' : 'Chat deleted');
}

// ───────────────────────────── message actions ─────────────────────────────

function openActions(id) {
  const m = st.messages.find((x) => x.id === id);
  if (!m || !$('sheet-backdrop').hidden) return;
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
  if (st.verified) {
    const v = document.createElement('p');
    v.textContent = '✅ You marked this chat as verified.';
    body.append(v);
  }
  const ok = await dialog({
    title: 'Safety code',
    body,
    okText: st.verified ? 'Done' : 'They match',
    cancelText: st.verified ? null : 'Close',
  });
  if (ok && !st.verified) {
    st.verified = true;
    await S.set('verified', true);
    updateHeader();
    toast('Marked as verified');
  }
}

async function changeNickname() {
  const value = await dialog({ title: 'Your nickname', input: st.myNick, okText: 'Save' });
  if (value === false) return;
  const nick = String(value).trim().replace(/\s+/g, ' ').slice(0, 30);
  if (!nick) return;
  st.myNick = nick;
  await S.set('nickname', nick);
  await sendNickname();
  toast('Nickname updated');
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

  $('btn-create').onclick = createChat;
  $('btn-join').onclick = joinChat;
  $('setup-code').onkeydown = (e) => { if (e.key === 'Enter') joinChat(); };

  $('btn-share').onclick = shareInvite;
  $('btn-copy').onclick = () => copyText(inviteLink(), 'Invite link copied. Paste it in a message to the other phone.');
  $('btn-cancel-invite').onclick = () => unpair(true);

  $('btn-menu').onclick = () => { $('menu-backdrop').hidden = false; };
  $('btn-peer').onclick = showVerify;
  $('menu-backdrop').onclick = (e) => {
    const action = e.target.closest('button')?.dataset.action;
    $('menu-backdrop').hidden = true;
    if (action === 'verify') showVerify();
    else if (action === 'nick') changeNickname();
    else if (action === 'clear') clearChat();
    else if (action === 'unpair') unpair(false);
  };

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

  // Phones pause apps in the background: reconnect and resend when PairChat comes back.
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) { st.hiddenAt = Date.now(); return; }
    if (st.sub && (!st.online || Date.now() - st.hiddenAt > 30_000)) st.sub.restart();
    flushOutbox();
  });
  window.addEventListener('online', () => { st.sub?.restart(); flushOutbox(); });
  setInterval(() => { if (!document.hidden) flushOutbox(); }, 60_000);
}
