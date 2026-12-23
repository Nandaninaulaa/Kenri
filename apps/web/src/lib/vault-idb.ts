// IndexedDB persistence for encrypted citizen-vault envelopes and verified regional bundles.
// Bundle records are kept in a separate object store and never share the vault wipe path.
const DB_NAME = "kenri-vault";
const DB_VERSION = 1;
const STORE = "envelopes";
const BUNDLE_STORE = "regional-bundles";

let dbPromise: Promise<IDBDatabase> | null = null;
let bundleDBPromise: Promise<IDBDatabase> | null = null;

function getDB(): Promise<IDBDatabase> {
  if (dbPromise) return dbPromise;
  const p = new Promise<IDBDatabase>((resolve, reject) => {
    if (typeof indexedDB === "undefined") {
      reject(new Error("IndexedDB is not available in this browser."));
      return;
    }
    let settled = false;
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      if (!req.result.objectStoreNames.contains(STORE)) req.result.createObjectStore(STORE);

    };
    req.onsuccess = () => {
      const db = req.result;
      if (settled) { db.close(); return; }
      settled = true;
      db.onversionchange = () => {
        db.close();
        if (dbPromise === p) dbPromise = null;
      };
      db.onclose = () => { if (dbPromise === p) dbPromise = null; };
      resolve(db);
    };
    req.onerror = () => {
      settled = true;
      reject(req.error ?? new Error("Could not open the vault database."));
    };
    req.onblocked = () => {
      if (settled) return;
      settled = true;
      reject(new Error("The vault database is blocked by another open tab. Close other Kenri tabs and try again."));
    };
  });
  dbPromise = p;
  p.catch(() => { if (dbPromise === p) dbPromise = null; });
  return p;
}

function getBundleDB(): Promise<IDBDatabase> {
  if (bundleDBPromise) return bundleDBPromise;
  const p = new Promise<IDBDatabase>((resolve, reject) => {
    const req = indexedDB.open("kenri-regional-bundles", 1);
    req.onupgradeneeded = () => req.result.createObjectStore(BUNDLE_STORE);
    req.onerror = () => reject(req.error);
    req.onsuccess = () => {
      req.result.onversionchange = () => { req.result.close(); bundleDBPromise = null; };
      resolve(req.result);
    };
  });
  bundleDBPromise = p;
  p.catch(() => { if (bundleDBPromise === p) bundleDBPromise = null; });
  return p;
}

function run<T>(
  storeName: string,
  mode: IDBTransactionMode,
  op: (store: IDBObjectStore) => IDBRequest<T>,
): Promise<T> {
  const connection = storeName === BUNDLE_STORE ? getBundleDB() : getDB();
  return connection.then((db) => new Promise<T>((resolve, reject) => {
    let tx: IDBTransaction;
    let req: IDBRequest<T>;
    try {
      tx = db.transaction(storeName, mode);
      req = op(tx.objectStore(storeName));
    } catch (err) {
      if (dbPromise === connection) dbPromise = null;
      try { db.close(); } catch { /* already closed */ }
      reject(err);
      return;
    }
    tx.oncomplete = () => resolve(req.result);
    tx.onerror = () => reject(tx.error ?? req.error);
    tx.onabort = () => reject(tx.error ?? new Error("IndexedDB transaction was aborted."));
  }));
}

export async function saveVaultEnvelope(key: string, envelope: unknown): Promise<void> {
  await run(STORE, "readwrite", (store) => store.put(envelope, key));
}
export async function loadVaultEnvelope<T = unknown>(key: string): Promise<T | null> {
  return ((await run<unknown>(STORE, "readonly", (store) => store.get(key))) as T) ?? null;
}
export async function deleteVaultEnvelope(key: string): Promise<void> {
  await run(STORE, "readwrite", (store) => store.delete(key));
}
export async function clearVault(): Promise<void> {
  await run(STORE, "readwrite", (store) => store.clear());
}
export async function listVaultKeys(): Promise<string[]> {
  const keys = await run<IDBValidKey[]>(STORE, "readonly", (store) => store.getAllKeys());
  return keys.filter((key): key is string => typeof key === "string");
}

export interface CachedRegionalBundle {
  region: string;
  createdAt: string;
  verifiedAt: number;
  wasm: ArrayBuffer;
  rulepacks: Array<{ slug: string; reviewDue: string; spec: Record<string, unknown> }>;
  original: unknown;
}

export async function saveRegionalBundle(bundle: CachedRegionalBundle): Promise<void> {
  const db = await getBundleDB();
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(BUNDLE_STORE, "readwrite");
    const store = tx.objectStore(BUNDLE_STORE);
    const key = bundle.region.toLowerCase();
    const req = store.get(key);
    let rollback = false;
    req.onsuccess = () => {
      if (req.result && Date.parse(req.result.createdAt) > Date.parse(bundle.createdAt)) {
        rollback = true;
        tx.abort();
      } else store.put(bundle, key);
    };
    tx.oncomplete = () => resolve();
    tx.onabort = () => reject(rollback ? new Error("An older regional bundle cannot replace a newer one.") : tx.error ?? new Error("Bundle save aborted."));
    tx.onerror = () => reject(tx.error);
  });
}
export async function loadRegionalBundle(region: string): Promise<CachedRegionalBundle | null> {
  return ((await run<unknown>(BUNDLE_STORE, "readonly", (store) => store.get(region.toLowerCase()))) as CachedRegionalBundle) ?? null;
}
export async function listRegionalBundles(): Promise<CachedRegionalBundle[]> {
  return run<CachedRegionalBundle[]>(BUNDLE_STORE, "readonly", (store) => store.getAll());
}
export async function deleteRegionalBundle(region: string): Promise<void> {
  await run(BUNDLE_STORE, "readwrite", (store) => store.delete(region.toLowerCase()));
}
export async function clearRegionalBundles(): Promise<void> {
  await run(BUNDLE_STORE, "readwrite", (store) => store.clear());
}
export async function loadRegionalRulepack(slug: string, region?: string, rulepackId?: string): Promise<{ spec: Record<string, unknown>; reviewDue: string; region: string } | null> {
  const bundles = await listRegionalBundles();
  const { verifyRegionalBundle } = await import('./bundle-verify');
  for (const cached of bundles.sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))) {
    try {
      const verified = await verifyRegionalBundle(cached.original);
      const rulepack = verified.rulepacks.find((entry) => rulepackId ? entry.spec.id === rulepackId : entry.slug === slug);
      if (rulepack && (!region || verified.region.toLowerCase() === region.toLowerCase())) return { spec: rulepack.spec, reviewDue: rulepack.reviewDue, region: verified.region };
    } catch {
      // Never execute a bundle whose signature or content no longer verifies.
    }
  }
  return null;
}

// Releases the shared connection (used by tests, and safe to call on sign-out).
export async function closeVaultDB(): Promise<void> {
  const bundle = bundleDBPromise;
  bundleDBPromise = null;
  if (bundle) { try { (await bundle).close(); } catch { /* open failed */ } }
  const p = dbPromise;
  dbPromise = null;
  if (!p) return;
  try { (await p).close(); } catch { /* open already failed */ }
}
