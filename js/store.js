// Storage on the phone itself (IndexedDB).
//  kv        – settings, keys (as non-extractable CryptoKey objects), pairing info
//  messages  – the chat history; it stays until one of you clears the chat
//  outbox    – encrypted items waiting for the other phone to confirm they arrived

const DB_NAME = 'pairchat';
const VERSION = 2;
let dbPromise;

function db() {
  if (!dbPromise) {
    dbPromise = new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, VERSION);
      req.onupgradeneeded = () => {
        const d = req.result;
        for (const name of [...d.objectStoreNames]) d.deleteObjectStore(name);
        d.createObjectStore('kv');
        d.createObjectStore('messages', { keyPath: 'id' });
        d.createObjectStore('outbox', { keyPath: 'id' });
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }
  return dbPromise;
}

function run(storeName, mode, fn) {
  return db().then((d) => new Promise((resolve, reject) => {
    const tx = d.transaction(storeName, mode);
    const req = fn(tx.objectStore(storeName));
    tx.oncomplete = () => resolve(req && req.result);
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error);
  }));
}

// key/value settings
export const get = (key) => run('kv', 'readonly', (s) => s.get(key));
export const set = (key, value) => run('kv', 'readwrite', (s) => s.put(value, key));
export const del = (...keys) => run('kv', 'readwrite', (s) => { keys.forEach((k) => s.delete(k)); });

// records (messages / outbox)
export const all = (store) => run(store, 'readonly', (s) => s.getAll());
export const getRec = (store, id) => run(store, 'readonly', (s) => s.get(id));
export const put = (store, rec) => run(store, 'readwrite', (s) => s.put(rec));
export const remove = (store, ...ids) => run(store, 'readwrite', (s) => { ids.forEach((id) => s.delete(id)); });
export const clearStore = (store) => run(store, 'readwrite', (s) => s.clear());
