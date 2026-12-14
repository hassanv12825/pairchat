// Talks to the relay (an ntfy server, by default the free public ntfy.sh).
// Only already-encrypted text goes through here. The relay cannot read any of it.

import { RELAY_URL } from './config.js';

let base = RELAY_URL.replace(/\/+$/, '');
// Local testing only: http://localhost:PORT/?relay=http://localhost:2586
if (location.hostname === 'localhost') {
  const r = new URLSearchParams(location.search).get('relay');
  if (r) base = r;
}

async function check(res) {
  if (res.status === 429) throw Object.assign(new Error('Too many messages right now. Wait a minute and try again.'), { code: 'limit' });
  if (!res.ok) throw new Error('Relay error ' + res.status);
  return res.json();
}

/** Publish a short (≤ 4 KB) text message. `keepalive` lets it finish while the app is closing. */
export async function publish(topic, text, keepalive = false) {
  return check(await fetch(`${base}/${topic}`, { method: 'POST', body: text, keepalive }));
}

/** Publish bigger data (pictures, long texts) as an attachment. Kept by ntfy.sh for 3 hours. */
export async function publishFile(topic, text, bytes) {
  return check(await fetch(`${base}/${topic}`, {
    method: 'PUT',
    body: bytes,
    headers: { 'X-Filename': 'data.bin', 'X-Message': text },
  }));
}

export const relayBase = () => base;

export async function download(url) {
  const res = await fetch(url);
  if (!res.ok) throw Object.assign(new Error('Download failed ' + res.status), { status: res.status });
  return new Uint8Array(await res.arrayBuffer());
}

/**
 * Live subscription. Reconnects by itself. `getSince()` is asked on every (re)connect so
 * messages that arrived while offline are fetched too (the relay keeps them 12 hours).
 */
export function subscribe(topic, getSince, onMessage, onStatus) {
  let es = null;
  let closed = false;
  let retry = 1000;
  let timer = null;

  function open() {
    clearTimeout(timer);
    if (closed) return;
    es?.close();
    es = new EventSource(`${base}/${topic}/sse?since=${encodeURIComponent(getSince())}`);
    es.onopen = () => { retry = 1000; onStatus(true); };
    es.onmessage = (e) => {
      try {
        const m = JSON.parse(e.data);
        if (m.event === 'message') onMessage(m);
      } catch { /* ignore junk */ }
    };
    es.onerror = () => {
      onStatus(false);
      es.close();
      timer = setTimeout(open, retry);
      retry = Math.min(retry * 2, 60000);
    };
  }
  open();
  return {
    restart: open,
    close() { closed = true; clearTimeout(timer); es?.close(); },
  };
}
