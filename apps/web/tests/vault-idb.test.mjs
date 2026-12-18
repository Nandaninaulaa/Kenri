import test from 'node:test';
import assert from 'node:assert/strict';
import {
  saveVaultEnvelope,
  loadVaultEnvelope,
  deleteVaultEnvelope,
  listVaultKeys,
  clearVault,
  closeVaultDB,
  saveRegionalBundle,
  listRegionalBundles,
  deleteRegionalBundle,
} from '../src/lib/vault-idb.ts';

// Minimal in-memory IndexedDB: enough for open, put/get/delete/clear/getAllKeys, blocked and versionchange.
function installFakeIndexedDB() {
  const stores = new Map();
  const state = { opens: 0, closes: 0, blockNextOpen: false, throwOnNextTransaction: false, dbs: [] };
  const later = (fn) => setTimeout(fn, 0);

  globalThis.indexedDB = {
    open() {
      const req = {};
      state.opens += 1;
      later(() => {
        if (state.blockNextOpen) {
          state.blockNextOpen = false;
          req.onblocked?.();
          return;
        }
        const db = {
          objectStoreNames: { contains: (name) => stores.has(name) },
          createObjectStore: (name) => stores.set(name, new Map()),
          close: () => {
            state.closes += 1;
          },
          transaction(name) {
            if (state.throwOnNextTransaction) {
              state.throwOnNextTransaction = false;
              throw new Error('InvalidStateError: the connection is closing');
            }
            const store = stores.get(name);
            const tx = {};
            let pending = 0;
            const run = (fn) => {
              const r = {};
              pending += 1;
              later(() => {
                r.result = fn();
                r.onsuccess?.();
                pending -= 1;
                if (pending === 0) later(() => tx.oncomplete?.());
              });
              return r;
            };
            tx.objectStore = () => ({
              put: (value, key) => run(() => (store.set(key, structuredClone(value)), key)),
              get: (key) => run(() => store.get(key)),
              delete: (key) => run(() => void store.delete(key)),
              clear: () => run(() => void store.clear()),
              getAllKeys: () => run(() => [...store.keys()]),
              getAll: () => run(() => [...store.values()]),
            });
            return tx;
          },
        };
        state.dbs.push(db);
        req.result = db;
        if (stores.size === 0) req.onupgradeneeded?.();
        req.onsuccess?.();
      });
      return req;
    },
  };
  return state;
}

async function fresh() {
  await closeVaultDB();
  return installFakeIndexedDB();
}

test('vault saves and loads an envelope, and returns null for a missing key', async () => {
  await fresh();
  const envelope = { kdf: 'PBKDF2-HMAC-SHA256', iterations: 600000, salt: 'a', nonce: 'b', ciphertext: 'c' };
  await saveVaultEnvelope('profile', envelope);
  assert.deepEqual(await loadVaultEnvelope('profile'), envelope);
  assert.equal(await loadVaultEnvelope('missing'), null);
});

test('vault reuses a single database connection across calls', async () => {
  const state = await fresh();
  await saveVaultEnvelope('a', { n: 1 });
  await loadVaultEnvelope('a');
  await listVaultKeys();
  await deleteVaultEnvelope('a');
  assert.equal(state.opens, 1);
});

test('deleteVaultEnvelope removes only the requested key and listVaultKeys reports the rest', async () => {
  await fresh();
  await saveVaultEnvelope('a', { n: 1 });
  await saveVaultEnvelope('b', { n: 2 });
  await deleteVaultEnvelope('a');
  assert.deepEqual(await listVaultKeys(), ['b']);
  assert.equal(await loadVaultEnvelope('a'), null);
});

test('clearVault removes every envelope', async () => {
  await fresh();
  await saveVaultEnvelope('a', { n: 1 });
  await saveVaultEnvelope('b', { n: 2 });
  await clearVault();
  assert.deepEqual(await listVaultKeys(), []);
});

test('a blocked open rejects with a clear message and the next call retries', async () => {
  const state = await fresh();
  state.blockNextOpen = true;
  await assert.rejects(() => saveVaultEnvelope('a', { n: 1 }), /blocked by another open tab/);
  await saveVaultEnvelope('a', { n: 1 });
  assert.equal(state.opens, 2);
  assert.deepEqual(await loadVaultEnvelope('a'), { n: 1 });
});

test('versionchange closes the connection and the next call reopens it', async () => {
  const state = await fresh();
  await saveVaultEnvelope('a', { n: 1 });
  state.dbs[0].onversionchange();
  assert.equal(state.closes, 1);
  assert.deepEqual(await loadVaultEnvelope('a'), { n: 1 });
  assert.equal(state.opens, 2);
});

test('a synchronous transaction failure drops the cached connection so the next call reopens', async () => {
  const state = await fresh();
  await saveVaultEnvelope('a', { n: 1 });
  state.throwOnNextTransaction = true;
  await assert.rejects(() => loadVaultEnvelope('a'), /InvalidStateError/);
  assert.equal(state.closes, 1);
  assert.deepEqual(await loadVaultEnvelope('a'), { n: 1 });
  assert.equal(state.opens, 2);
});


test('regional bundles use a separate store and survive the citizen-vault wipe', async () => {
  await fresh();
  await saveVaultEnvelope('profile', { ciphertext: 'secret' });
  await saveRegionalBundle({
    region: 'United Kingdom',
    createdAt: '2026-12-19T00:00:00Z',
    verifiedAt: 1,
    wasm: new ArrayBuffer(4),
    rulepacks: [],
    original: { signed: true },
  });
  await clearVault();
  assert.deepEqual(await listVaultKeys(), []);
  const bundles = await listRegionalBundles();
  assert.equal(bundles.length, 1);
  assert.equal(bundles[0].region, 'United Kingdom');
  await deleteRegionalBundle('United Kingdom');
  assert.deepEqual(await listRegionalBundles(), []);
});
