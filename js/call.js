// Voice calls.
//
// How the call is protected (end-to-end):
//  • The sound goes straight from one phone to the other over WebRTC, and WebRTC always
//    encrypts it (DTLS-SRTP). Nothing can turn that off.
//  • To set up a call, each phone sends the other a "call description" that includes the
//    fingerprint of its encryption key. Those descriptions travel ONLY inside PairChat's own
//    end-to-end encrypted channel (the same AES-256 key as your messages). So nobody in
//    between, not the relay and not an internet server, can read them, change them, or
//    put their own key in. The phones refuse any connection whose key doesn't match the
//    fingerprint they received.
//  • If the phones can't reach each other directly, a TURN relay (only if one is configured
//    in config.js) can pass the sound along. It only ever sees encrypted data.

import { ICE_SERVERS } from './config.js';
import { b64uEncode, b64uDecode, randomId } from './crypto.js';

const RING_TIMEOUT = 45_000;     // no answer after this → give up
const CONNECT_TIMEOUT = 25_000;  // accepted but no sound path after this → give up
const DROP_AFTER = 15_000;       // connection lost for this long → end the call
const STALE_AFTER = 60_000;      // ignore call requests older than this (e.g. replayed later)
const PING_AFTER = 3000;         // partner's phone hasn't started ringing → wake it

const $ = (id) => document.getElementById(id);
let hooks = null;
let call = null; // the current call, or null
let minimized = false; // call screen hidden so the chat can be used during the call

/**
 * hooks: send(ev) → Promise (encrypts + sends a call event to the partner), role() → 'A'|'B',
 * toast(text), log({mine, text}), notify() (wake the partner's phone), local(text) (notification)
 */
export function setup(h) {
  hooks = h;
  $('btn-call-end').onclick = () => (call?.state === 'incoming' ? decline() : hangUp('end'));
  $('btn-call-accept').onclick = accept;
  $('btn-call-mute').onclick = toggleMute;
  $('btn-call-out').onclick = openOutputs;
  setupScreenOff();
  $('call-outputs').onclick = (e) => { if (e.target === $('call-outputs')) closeOutputs(); };
  navigator.mediaDevices?.addEventListener?.('devicechange', () => { if (!$('call-outputs').hidden) openOutputs(); });
  $('btn-call-min').onclick = () => { minimized = true; renderUi(); };
  $('call-bar').onclick = () => { minimized = false; renderUi(); };
  // Phones only allow sound after a tap; get the ringtone player ready on any tap.
  document.addEventListener('pointerdown', () => audioCtx()?.resume?.().catch(() => {}), { passive: true });
}

export const supported = () => !!(window.RTCPeerConnection && navigator.mediaDevices?.getUserMedia);
export const inCall = () => !!call;

/** Bring the call screen back (when the chat is shown during a call). */
export function showScreen() { minimized = false; renderUi(); }

/** Ends any call right away without telling the partner (used when the chat itself ends). */
export function reset() {
  if (call) cleanup(call);
  call = null;
  hideUi();
}

// ───────────────────────────── starting / answering ─────────────────────────────

export async function start() {
  if (call) return;
  if (!supported()) { hooks.toast('This browser can’t make calls.'); return; }
  const me = newCall(randomId(), 'out');
  call = me;
  setState(me, 'calling');
  try {
    me.stream = await getMic();
  } catch (e) {
    if (call === me) end(me, { toast: micError(e), noLog: true });
    return;
  }
  if (call !== me) { stopStream(me.stream); return; }
  try {
    makePeer(me);
    await me.pc.setLocalDescription(await me.pc.createOffer());
    await gathered(me.pc, 1200);
    if (call !== me) return;
    const sdp = me.pc.localDescription.sdp;
    me.outIce = []; // the ones gathered so far are inside the description already
    await send(me, { k: 'call', ...(await pack(sdp)) });
    me.descSent = true;
    flushIce(me);
  } catch (e) {
    console.error(e);
    if (call === me) end(me, { toast: 'Couldn’t start the call. Check your connection and try again.', noLog: true });
    return;
  }
  me.timers.ring = setTimeout(() => call === me && hangUp('timeout'), RING_TIMEOUT);
  me.timers.ping = setTimeout(() => call === me && me.state === 'calling' && hooks.notify(), PING_AFTER);
}

async function accept() {
  const me = call;
  if (!me || me.state !== 'incoming') return;
  stopTones();
  setState(me, 'connecting');
  try {
    me.stream = await getMic();
  } catch (e) {
    if (call !== me) return;
    send(me, { k: 'hangup', why: 'decline' }).catch(() => {});
    end(me, { toast: micError(e) });
    return;
  }
  if (call !== me) { stopStream(me.stream); return; }
  try {
    makePeer(me);
    await me.pc.setRemoteDescription({ type: 'offer', sdp: me.offer });
    for (const c of me.pendingIce.splice(0)) await me.pc.addIceCandidate(c).catch(() => {});
    await me.pc.setLocalDescription(await me.pc.createAnswer());
    await gathered(me.pc, 700);
    if (call !== me) return;
    const sdp = me.pc.localDescription.sdp;
    me.outIce = [];
    await send(me, { k: 'answer', ...(await pack(sdp)) });
    me.descSent = true;
    flushIce(me);
    me.timers.connect = setTimeout(() => call === me && !me.connectedAt && hangUp('failed'), CONNECT_TIMEOUT);
  } catch (e) {
    console.error(e);
    if (call === me) hangUp('failed');
  }
}

function decline() {
  const me = call;
  if (!me) return;
  send(me, { k: 'hangup', why: 'decline' }).catch(() => {});
  end(me, {});
}

/** Hang up (or cancel) the current call and tell the partner. */
export function hangUp(why) {
  const me = call;
  if (!me) return;
  send(me, { k: 'hangup', why }).catch(() => {});
  const toast = {
    timeout: 'No answer',
    failed: 'The call couldn’t connect. Try again, ideally with both phones on Wi-Fi.',
    lost: 'Call dropped: the connection was lost.',
  }[why];
  end(me, { toast, outcome: why });
}

// ───────────────────────────── events from the partner ─────────────────────────────

export async function handle(ev) {
  switch (ev.k) {
    case 'call': return onOffer(ev);
    case 'ringing':
      if (match(ev, 'out') && call.state === 'calling') {
        clearTimeout(call.timers.ping); // their app is open: no need to wake the phone
        setState(call, 'ringing');
      }
      return;
    case 'answer': return onAnswer(ev);
    case 'ice': {
      if (!match(ev)) return;
      for (const c of Array.isArray(ev.c) ? ev.c : []) {
        if (call.pc?.remoteDescription) await call.pc.addIceCandidate(c).catch(() => {});
        else call.pendingIce.push(c);
      }
      return;
    }
    case 'hangup': {
      if (!match(ev)) return;
      const me = call;
      const toast = {
        decline: me.dir === 'out' ? 'Your partner can’t answer right now.' : null,
        busy: 'Your partner is busy.',
        end: me.connectedAt ? 'Call ended' : null,
        lost: 'Call dropped: the connection was lost.',
        failed: 'The call couldn’t connect. Try again, ideally with both phones on Wi-Fi.',
      }[ev.why];
      if (me.dir === 'in' && !me.connectedAt && document.hidden) hooks.local('📞 Missed voice call');
      end(me, { toast, outcome: ev.why });
      return;
    }
    default:
  }
}

const match = (ev, dir) => call && call.cid === ev.cid && (!dir || call.dir === dir);

async function onOffer(ev) {
  if (typeof ev.cid !== 'string' || Date.now() - ev.ts > STALE_AFTER) return;
  if (call?.cid === ev.cid) return;
  if (call) {
    const bothCalling = call.dir === 'out' && !call.answered && !call.connectedAt;
    if (bothCalling && hooks.role() === 'A') return; // both called at once: the partner takes our call
    if (bothCalling) {
      cleanup(call); // both called at once: we take theirs
      call = null;
    } else {
      hooks.send({ k: 'hangup', cid: ev.cid, why: 'busy' }).catch(() => {});
      return;
    }
  }
  let offer;
  try { offer = await unpack(ev); } catch { return; }
  if (call) return;
  const me = newCall(ev.cid, 'in');
  me.offer = offer;
  call = me;
  setState(me, 'incoming');
  send(me, { k: 'ringing' }).catch(() => {});
  if (document.hidden) hooks.local('📞 Incoming voice call');
  me.timers.ring = setTimeout(() => call === me && me.state === 'incoming' && end(me, {}), RING_TIMEOUT + 5000);
}

async function onAnswer(ev) {
  if (!match(ev, 'out') || call.answered) return;
  const me = call;
  me.answered = true;
  clearTimeout(me.timers.ring);
  clearTimeout(me.timers.ping);
  setState(me, 'connecting');
  try {
    await me.pc.setRemoteDescription({ type: 'answer', sdp: await unpack(ev) });
    for (const c of me.pendingIce.splice(0)) await me.pc.addIceCandidate(c).catch(() => {});
  } catch (e) {
    console.error(e);
    if (call === me) hangUp('failed');
    return;
  }
  me.timers.connect = setTimeout(() => call === me && !me.connectedAt && hangUp('failed'), CONNECT_TIMEOUT);
}

// ───────────────────────────── WebRTC plumbing ─────────────────────────────

function newCall(cid, dir) {
  return {
    cid, dir, state: null, pc: null, stream: null, offer: null, answered: false,
    descSent: false, outIce: [], pendingIce: [], iceTimer: null, chain: Promise.resolve(),
    timers: {}, connectedAt: 0, muted: false, wakeLock: null, clock: null,
  };
}

/** Sends call events strictly in order (description before its network addresses). */
function send(me, ev) {
  me.chain = me.chain.then(() => hooks.send({ ...ev, cid: me.cid }));
  return me.chain;
}

function getMic() {
  return navigator.mediaDevices.getUserMedia({
    audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
    video: false,
  });
}

function micError(e) {
  if (e && (e.name === 'NotAllowedError' || e.name === 'SecurityError')) {
    return 'PairChat isn’t allowed to use the microphone. Allow it in your phone’s settings and try again.';
  }
  if (e && e.name === 'NotFoundError') return 'No microphone found.';
  return 'Could not use the microphone.';
}

function makePeer(me) {
  const pc = new RTCPeerConnection({ iceServers: ICE_SERVERS, bundlePolicy: 'max-bundle', rtcpMuxPolicy: 'require' });
  me.pc = pc;
  for (const t of me.stream.getTracks()) pc.addTrack(t, me.stream);
  pc.onicecandidate = (e) => {
    if (!e.candidate || !e.candidate.candidate) return;
    me.outIce.push(e.candidate.toJSON());
    clearTimeout(me.iceTimer);
    me.iceTimer = setTimeout(() => flushIce(me), 250);
  };
  pc.ontrack = (e) => {
    if (call !== me) return;
    const a = $('call-audio');
    a.srcObject = e.streams[0] || new MediaStream([e.track]);
    a.play().catch(() => {});
    restoreOutput();
  };
  pc.oniceconnectionstatechange = () => onNetwork(me);
  pc.onconnectionstatechange = () => onNetwork(me);
}

/** Network addresses found after the description was sent go in small batches. */
function flushIce(me) {
  if (!me.descSent || !me.outIce.length || call !== me) return;
  send(me, { k: 'ice', c: me.outIce.splice(0) }).catch(() => {});
}

function gathered(pc, maxWait) {
  if (pc.iceGatheringState === 'complete') return Promise.resolve();
  return new Promise((resolve) => {
    const t = setTimeout(done, maxWait);
    function done() {
      clearTimeout(t);
      pc.removeEventListener('icegatheringstatechange', check);
      resolve();
    }
    function check() { if (pc.iceGatheringState === 'complete') done(); }
    pc.addEventListener('icegatheringstatechange', check);
  });
}

function onNetwork(me) {
  if (call !== me || !me.pc) return;
  const ice = me.pc.iceConnectionState;
  const conn = me.pc.connectionState;
  if (conn === 'connected' || (!conn && (ice === 'connected' || ice === 'completed'))) {
    clearTimeout(me.timers.drop);
    me.timers.drop = null;
    if (!me.connectedAt) {
      me.connectedAt = Date.now();
      clearTimeout(me.timers.connect);
      keepScreenOn(me);
    }
    setState(me, 'active');
  } else if (conn === 'failed' || ice === 'failed') {
    hangUp(me.connectedAt ? 'lost' : 'failed');
  } else if ((conn === 'disconnected' || ice === 'disconnected') && me.connectedAt) {
    setState(me, 'reconnecting');
    if (!me.timers.drop) me.timers.drop = setTimeout(() => call === me && hangUp('lost'), DROP_AFTER);
  }
}

/** Call descriptions are a few KB of text; squeeze them so they fit in one relay message. */
async function pack(sdp) {
  if (typeof CompressionStream === 'undefined') return { sdp };
  try {
    const stream = new Blob([sdp]).stream().pipeThrough(new CompressionStream('deflate-raw'));
    return { z: b64uEncode(new Uint8Array(await new Response(stream).arrayBuffer())) };
  } catch {
    return { sdp };
  }
}

async function unpack(ev) {
  let sdp = ev.sdp;
  if (typeof ev.z === 'string') {
    const stream = new Blob([b64uDecode(ev.z)]).stream().pipeThrough(new DecompressionStream('deflate-raw'));
    sdp = await new Response(stream).text();
  }
  if (typeof sdp !== 'string' || sdp.length > 30_000 || !/^v=0/.test(sdp)) throw new Error('bad call description');
  return sdp;
}

function stopStream(stream) {
  stream?.getTracks().forEach((t) => t.stop());
}

async function keepScreenOn(me) {
  try {
    me.wakeLock = await navigator.wakeLock?.request('screen');
    if (call !== me) me.wakeLock?.release().catch(() => {});
  } catch { /* not available: fine */ }
}

function cleanup(me) {
  Object.values(me.timers).forEach(clearTimeout);
  clearTimeout(me.iceTimer);
  clearInterval(me.clock);
  stopTones();
  stopStream(me.stream);
  try { me.pc?.close(); } catch { /* already closed */ }
  me.wakeLock?.release().catch(() => {});
  const a = $('call-audio');
  a.pause();
  a.srcObject = null;
}

/** Finish the call locally: clean up, add a line to the chat, close the call screen. */
function end(me, { toast, outcome, noLog }) {
  if (call !== me) return;
  cleanup(me);
  call = null;
  hideUi();
  if (!noLog) {
    let text;
    if (me.connectedAt) text = '📞 Voice call · ' + duration(Date.now() - me.connectedAt);
    else if (me.dir === 'in') text = '📞 Missed voice call';
    else if (outcome === 'failed') text = '📞 Voice call · Couldn’t connect';
    else text = '📞 Voice call · No answer';
    hooks.log({ mine: me.dir === 'out', text });
  }
  if (toast) hooks.toast(toast);
}

function toggleMute() {
  if (!call?.stream) return;
  call.muted = !call.muted;
  call.stream.getAudioTracks().forEach((t) => { t.enabled = !call.muted; });
  $('btn-call-mute').classList.toggle('on', call.muted);
  $('btn-call-mute').setAttribute('aria-pressed', String(call.muted));
  $('call-mute-label').textContent = call.muted ? 'Unmute' : 'Mute';
}

// ───────────────────────────── call screen ─────────────────────────────

function setState(me, state) {
  if (call !== me || me.state === state) return;
  me.state = state;
  if (state === 'incoming') minimized = false;
  const screen = $('call-screen');
  screen.dataset.state = state;
  $('btn-call-min').hidden = state === 'incoming';
  renderUi();
  const incoming = state === 'incoming';
  $('btn-call-accept').hidden = !incoming;
  $('btn-call-mute').hidden = incoming;
  $('btn-call-out').hidden = incoming;
  $('btn-call-dark').hidden = incoming;
  $('call-end-label').textContent = incoming ? 'Decline' : 'End';
  clearInterval(me.clock);
  if (state === 'active') {
    const tick = () => setStatus(duration(Date.now() - me.connectedAt));
    tick();
    me.clock = setInterval(tick, 1000);
  } else {
    setStatus({
      calling: 'Calling…', ringing: 'Ringing…', incoming: 'Incoming voice call',
      connecting: 'Connecting…', reconnecting: 'Reconnecting…',
    }[state]);
  }
  if (state === 'incoming') playTones('ring');
  else if (state === 'ringing') playTones('ringback');
  else stopTones();
}

function setStatus(text) {
  $('call-status').textContent = text;
  $('call-bar-text').textContent = 'Tap to return to call · ' + text;
}

function renderUi() {
  $('call-screen').hidden = !call || (minimized && call.state !== 'incoming');
  $('call-bar').hidden = !call || !$('call-screen').hidden;
}

function hideUi() {
  minimized = false;
  closeOutputs();
  screenOn();
  $('call-screen').hidden = true;
  $('call-bar').hidden = true;
  $('btn-call-mute').classList.remove('on');
  $('call-mute-label').textContent = 'Mute';
}

function duration(ms) {
  const s = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const ss = String(s % 60).padStart(2, '0');
  return h ? `${h}:${String(m).padStart(2, '0')}:${ss}` : `${m}:${ss}`;
}

// ───────────────────────────── sound output (speaker, earpiece, headphones, Bluetooth…) ─────────────────────────────
// Choosing the output needs the browser's setSinkId: iPhone (iOS 18.4+), computers.
// Chrome on Android doesn't offer it (an Android limitation), so there we explain instead.

const OUT_KEY = 'pairchat-audio-out';
const canPickOutput = () => typeof HTMLMediaElement !== 'undefined' && 'setSinkId' in HTMLMediaElement.prototype;

async function listOutputs() {
  try {
    return (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind === 'audiooutput');
  } catch {
    return [];
  }
}

function outputName(d, i) {
  const label = (d.label || '').replace(/^Default\s*-\s*/i, '').trim();
  if (d.deviceId === 'default' || d.deviceId === '') return label ? `Automatic (${label})` : 'Automatic';
  return label || `Sound device ${i + 1}`;
}

function setOutputLabel(name) {
  $('call-out-label').textContent = name && !/^Automatic/.test(name) ? (name.length > 14 ? name.slice(0, 13) + '…' : name) : 'Audio';
}

async function openOutputs() {
  const box = $('call-outputs');
  const list = $('call-outputs-list');
  const note = $('call-outputs-note');
  list.replaceChildren();
  note.textContent = '';
  const add = (text, fn, selected) => {
    const b = document.createElement('button');
    b.className = 'call-output' + (selected ? ' selected' : '');
    b.textContent = text;
    b.onclick = fn;
    list.append(b);
  };
  if (!canPickOutput()) {
    $('call-outputs-title').textContent = 'Where the sound plays';
    note.textContent = /Android/i.test(navigator.userAgent)
      ? 'On Android, the phone decides where call sound plays, and apps opened in the browser can’t change it. To use headphones or a Bluetooth device, connect it and the sound moves there automatically. Use the volume buttons to make it louder.'
      : /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1)
        ? 'To choose the speaker, headphones or Bluetooth here, update your iPhone to iOS 18.4 or newer. Until then, the iPhone decides where the sound plays.'
        : 'This browser can’t choose where the sound plays. It uses your device’s default speaker or headphones.';
  } else {
    $('call-outputs-title').textContent = 'Play the call on';
    const outs = await listOutputs();
    const current = $('call-audio').sinkId || '';
    const known = outs.some((d) => d.deviceId === current);
    outs.forEach((d, i) => {
      const name = outputName(d, i);
      const selected = d.deviceId === current || (!known && i === 0);
      add((selected ? '✓ ' : '') + name, () => chooseOutput(d.deviceId, name), selected);
    });
    if (navigator.mediaDevices.selectAudioOutput) {
      add('Other device…', async () => {
        try {
          const d = await navigator.mediaDevices.selectAudioOutput();
          await chooseOutput(d.deviceId, d.label || 'Sound device');
        } catch { /* cancelled */ }
      });
    }
    if (outs.length <= 1) note.textContent = 'No other speakers or headphones found. Connect headphones or a Bluetooth device and they’ll appear here.';
  }
  add('Close', closeOutputs);
  box.hidden = false;
}

function closeOutputs() {
  $('call-outputs').hidden = true;
}

async function chooseOutput(deviceId, name) {
  try {
    await $('call-audio').setSinkId(deviceId);
    localStorage.setItem(OUT_KEY, deviceId);
    setOutputLabel(name);
    closeOutputs();
    hooks.toast('🔊 Sound: ' + name);
  } catch (e) {
    console.error(e);
    hooks.toast('Couldn’t switch to that device.');
  }
}

/** Use the output chosen last time, if that device is still there. */
async function restoreOutput() {
  setOutputLabel(null);
  if (!canPickOutput()) return;
  const saved = localStorage.getItem(OUT_KEY);
  if (!saved) return;
  const outs = await listOutputs();
  const i = outs.findIndex((d) => d.deviceId === saved);
  if (i < 0) return;
  try {
    await $('call-audio').setSinkId(saved);
    setOutputLabel(outputName(outs[i], i));
  } catch { /* fall back to the default */ }
}

// ───────────────────────────── screen off at the ear ─────────────────────────────
// Browsers don't let web apps use the phone's proximity sensor. Instead:
//  • "Screen off" makes the screen completely black and ignores touches (slide to unlock).
//  • If a cheek or ear touches the screen during a call (a big touch, or several at once),
//    the screen goes black by itself, before that touch can press anything.

const CHEEK_RADIUS = 22; // CSS px; a fingertip is usually well below this

function setupScreenOff() {
  $('btn-call-dark').onclick = screenOff;
  $('call-screen').addEventListener('touchstart', (e) => {
    if (!call || call.state === 'incoming' || !$('call-black').hidden) return;
    const big = [...e.touches].some((t) => Math.max(t.radiusX || 0, t.radiusY || 0) >= CHEEK_RADIUS);
    if (e.touches.length >= 2 || big) {
      e.preventDefault(); // stops that touch from pressing a button
      e.stopPropagation();
      screenOff();
    }
  }, { capture: true, passive: false });

  const knob = $('call-unlock-knob');
  const track = $('call-unlock');
  let startX = null;
  const max = () => track.clientWidth - knob.offsetWidth - 8;
  knob.addEventListener('pointerdown', (e) => {
    startX = e.clientX;
    knob.setPointerCapture(e.pointerId);
    knob.style.transition = 'none';
  });
  knob.addEventListener('pointermove', (e) => {
    if (startX === null) return;
    const x = Math.min(max(), Math.max(0, e.clientX - startX));
    knob.style.transform = `translateX(${x}px)`;
  });
  const release = (e) => {
    if (startX === null) return;
    const x = Math.min(max(), Math.max(0, e.clientX - startX));
    startX = null;
    knob.style.transition = '';
    knob.style.transform = '';
    if (x >= max() * 0.85) screenOn();
  };
  knob.addEventListener('pointerup', release);
  knob.addEventListener('pointercancel', release);
  // Any touch on the black screen (except the slider) does nothing.
  $('call-black').addEventListener('click', (e) => e.stopPropagation());
}

function screenOff() {
  if (!call) return;
  closeOutputs();
  $('call-black').hidden = false;
}

function screenOn() {
  $('call-black').hidden = true;
}

// ───────────────────────────── ringtones (made on the phone, no sound files) ─────────────────────────────

let actx = null;
let toneTimer = null;

function audioCtx() {
  if (!actx) {
    const AC = window.AudioContext || window.webkitAudioContext;
    if (!AC) return null;
    try { actx = new AC(); } catch { return null; }
  }
  return actx;
}

function beep(freqs, start, length, volume) {
  const ctx = audioCtx();
  if (!ctx) return;
  const t0 = ctx.currentTime + start;
  const gain = ctx.createGain();
  gain.gain.setValueAtTime(0, t0);
  gain.gain.linearRampToValueAtTime(volume, t0 + 0.03);
  gain.gain.setValueAtTime(volume, t0 + length - 0.05);
  gain.gain.linearRampToValueAtTime(0, t0 + length);
  gain.connect(ctx.destination);
  for (const f of freqs) {
    const o = ctx.createOscillator();
    o.frequency.value = f;
    o.connect(gain);
    o.start(t0);
    o.stop(t0 + length);
  }
}

function playTones(kind) {
  stopTones();
  audioCtx()?.resume?.().catch(() => {});
  const once = kind === 'ring'
    ? () => { beep([784], 0, 0.35, 0.25); beep([659], 0.45, 0.35, 0.25); beep([784], 0.9, 0.35, 0.25); navigator.vibrate?.([500, 300, 500]); }
    : () => beep([440, 480], 0, 1.5, 0.08);
  once();
  toneTimer = setInterval(once, kind === 'ring' ? 2600 : 4000);
}

function stopTones() {
  clearInterval(toneTimer);
  toneTimer = null;
  navigator.vibrate?.(0);
}
