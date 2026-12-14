// End-to-end encryption for PairChat, built only on the browser's Web Crypto API.
//
// Pairing:
//  - Phone A makes a random 256-bit invite secret and its own ECDH P-256 key pair.
//    The private key is NON-EXTRACTABLE and never leaves the phone.
//    The invite code = secret + A's public key.
//  - Phone B reads the invite, makes its own key pair and sends its public key.
//  - Both compute ECDH(own private key, other public key). The shared key is
//    HKDF-SHA256(ECDH result, salt = invite secret) → AES-256-GCM.
//    So decrypting needs BOTH a phone's private key and the invite secret.
//    Someone who only sees the invite code still can't read anything.
//  - The relay address ("topic") is also derived from the secret, so nobody can guess it.
//
// Every message, picture, nickname and control signal is one encrypted "event":
// AES-256-GCM with a fresh random IV. The relay sees only random-looking bytes.
// The "safety code" hashes both public keys: if both phones show the same code,
// nobody swapped keys in the middle.

const te = new TextEncoder();
const td = new TextDecoder();
const subtle = globalThis.crypto.subtle;

export const utf8 = { encode: (s) => te.encode(s), decode: (b) => td.decode(b) };

export function b64uEncode(bytes) {
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function b64uDecode(str) {
  const s = atob(str.replace(/-/g, '+').replace(/_/g, '/'));
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
  return out;
}

export const randomBytes = (n) => crypto.getRandomValues(new Uint8Array(n));
export const randomId = (n = 12) => b64uEncode(randomBytes(n));

/** New ECDH identity for this phone. The private key cannot be exported. */
export async function generateIdentity() {
  const kp = await subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, false, ['deriveBits']);
  const publicRaw = new Uint8Array(await subtle.exportKey('raw', kp.publicKey));
  return { privateKey: kp.privateKey, publicRaw };
}

/** Shared AES-256-GCM chat key. Needs my private key, the partner's public key AND the invite secret. */
export async function deriveChatKey(myPrivateKey, peerPublicRaw, secret) {
  const peer = await subtle.importKey('raw', peerPublicRaw, { name: 'ECDH', namedCurve: 'P-256' }, false, []);
  const shared = await subtle.deriveBits({ name: 'ECDH', public: peer }, myPrivateKey, 256);
  const hkdfKey = await subtle.importKey('raw', shared, 'HKDF', false, ['deriveKey']);
  return subtle.deriveKey(
    { name: 'HKDF', hash: 'SHA-256', salt: secret, info: te.encode('pairchat v2 chat key') },
    hkdfKey,
    { name: 'AES-GCM', length: 256 },
    false, // non-extractable
    ['encrypt', 'decrypt'],
  );
}

/** Relay topic name derived from the invite secret (unguessable). */
export async function topicFor(secret) {
  const data = new Uint8Array([...te.encode('pairchat-topic:'), ...secret]);
  const h = new Uint8Array(await subtle.digest('SHA-256', data));
  return 'pc_' + b64uEncode(h).slice(0, 40);
}

/** Each phone's notification topic (only "you have a message" pings go there). */
export async function notifyTopicFor(secret, role) {
  const data = new Uint8Array([...te.encode('pairchat-notify:' + role + ':'), ...secret]);
  const h = new Uint8Array(await subtle.digest('SHA-256', data));
  return 'pcn_' + b64uEncode(h).slice(0, 40);
}

/** Encrypt bytes → one byte array: IV (12 bytes) followed by ciphertext. */
export async function seal(key, plainBytes, aad) {
  const iv = randomBytes(12);
  const ct = new Uint8Array(await subtle.encrypt({ name: 'AES-GCM', iv, additionalData: te.encode(aad) }, key, plainBytes));
  const out = new Uint8Array(12 + ct.length);
  out.set(iv, 0);
  out.set(ct, 12);
  return out;
}

/** Decrypt the output of seal(). Throws if tampered with or the key is wrong. */
export async function open(key, sealed, aad) {
  return new Uint8Array(await subtle.decrypt(
    { name: 'AES-GCM', iv: sealed.subarray(0, 12), additionalData: te.encode(aad) }, key, sealed.subarray(12)));
}

/** Safety code shown on both phones: 6 groups of 5 digits derived from both public keys. */
export async function safetyCode(pubA, pubB) {
  const [x, y] = compareBytes(pubA, pubB) <= 0 ? [pubA, pubB] : [pubB, pubA];
  const joined = new Uint8Array(x.length + y.length);
  joined.set(x, 0);
  joined.set(y, x.length);
  const h = new Uint8Array(await subtle.digest('SHA-256', joined));
  const view = new DataView(h.buffer);
  const groups = [];
  for (let i = 0; i < 6; i++) groups.push(String(view.getUint32(i * 4) % 100000).padStart(5, '0'));
  return groups;
}

export function bytesEqual(a, b) {
  return !!a && !!b && a.length === b.length && compareBytes(a, b) === 0;
}

function compareBytes(a, b) {
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) if (a[i] !== b[i]) return a[i] - b[i];
  return a.length - b.length;
}
