import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { runInNewContext } from 'node:vm';
import { webcrypto } from 'node:crypto';
import {
  catalogCacheKey,
  loadCachedCatalogSearch,
  saveCachedCatalogSearch,
} from '../src/lib/cloud-programs.ts';

const publicDir = resolve(process.cwd(), 'apps/web/public');
const swSource = readFileSync(resolve(publicDir, 'sw.js'), 'utf8');

function createStorage() {
  const values = new Map();
  return {
    values,
    get length() {
      return values.size;
    },
    key(index) {
      return [...values.keys()][index] ?? null;
    },
    getItem(key) {
      return values.get(key) ?? null;
    },
    setItem(key, value) {
      values.set(key, String(value));
    },
    removeItem(key) {
      values.delete(key);
    },
  };
}

function setWindow(value, callback) {
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'window');
  Object.defineProperty(globalThis, 'window', { configurable: true, value });
  try {
    callback();
  } finally {
    if (previous) Object.defineProperty(globalThis, 'window', previous);
    else delete globalThis.window;
  }
}

function sampleResult() {
  return {
    programs: [
      {
        id: 'p-1',
        title: 'Housing Support',
        region: 'India',
        category: 'Housing',
        authority: 'Ministry',
        description: 'Support grant',
        source: 'https://example.gov/housing',
        published_at: '2026-12-01T00:00:00Z',
      },
    ],
    total_count: 1,
    catalog_count: 1,
    facets: { regions: ['India'], categories: ['Housing'] },
    has_more: false,
    next_cursor: null,
  };
}

function createWorker(fetchImpl) {
  const origin = 'https://kenri.test';
  const handlers = new Map();
  const stores = new Map();
  const workerFetch = (input, options) =>
    fetchImpl(
      typeof input === 'string' ? new Request(new URL(input, origin), options) : input,
      options,
    );
  const cacheKey = (request) =>
    new URL(typeof request === 'string' ? request : request.url, origin).href;
  const caches = {
    async open(name) {
      if (!stores.has(name)) stores.set(name, new Map());
      const store = stores.get(name);
      return {
        async match(request) {
          return store.get(cacheKey(request))?.clone() ?? null;
        },
        async put(request, response) {
          store.set(cacheKey(request), response.clone());
        },
        async keys() {
          return [...store.keys()].map((key) => new Request(key));
        },
        async delete(request) {
          return store.delete(cacheKey(request));
        },
        async addAll(resources) {
          for (const resource of resources) {
            const request = new Request(new URL(resource, origin));
            const response = await workerFetch(request);
            if (!response.ok) throw new Error(`Failed to precache ${resource}`);
            store.set(cacheKey(request), response.clone());
          }
        },
      };
    },
    async keys() {
      return [...stores.keys()];
    },
    async delete(name) {
      return stores.delete(name);
    },
    async match(request) {
      for (const name of stores.keys()) {
        const response = await (await this.open(name)).match(request);
        if (response) return response;
      }
      return null;
    },
  };
  const lifecycle = { skipWaitingCalled: false };
  const self = {
    location: { origin },
    addEventListener(type, handler) {
      handlers.set(type, handler);
    },
    skipWaiting: async () => {
      lifecycle.skipWaitingCalled = true;
    },
    clients: { claim: async () => {} },
  };

  runInNewContext(swSource, {
    self,
    caches,
    fetch: workerFetch,
    URL,
    Request,
    Response,
    Headers,
    TextEncoder,
    Uint8Array,
    crypto: webcrypto,
  });

  return { handlers, caches, origin, stores, lifecycle };
}

function createEvent(request) {
  const lifetimePromises = [];
  let responsePromise;
  return {
    request,
    lifetimePromises,
    get responsePromise() {
      return responsePromise;
    },
    waitUntil(promise) {
      lifetimePromises.push(promise);
    },
    respondWith(promise) {
      responsePromise = Promise.resolve(promise);
    },
  };
}

test('manifest.webmanifest includes icons, description, and scope for PWA installability', () => {
  const manifest = JSON.parse(readFileSync(resolve(publicDir, 'manifest.webmanifest'), 'utf8'));
  assert.equal(manifest.scope, '/');
  assert.equal(manifest.start_url, '/');
  assert.equal(manifest.display, 'standalone');
  assert.ok(typeof manifest.description === 'string' && manifest.description.length > 10);
  assert.ok(Array.isArray(manifest.icons) && manifest.icons.length >= 2);
  for (const icon of manifest.icons) {
    assert.ok(existsSync(resolve(publicDir, icon.src.replace(/^\//, ''))), `Missing icon ${icon.src}`);
  }
});

test('service worker precaches shell dependencies and required assets before activation', async () => {
  const html = '<link href="/_next/static/css/app.css" rel="stylesheet"><script src="/_next/static/chunks/app.js"></script>';
  const worker = createWorker(async (request) => {
    const url = new URL(request.url);
    if (url.pathname === '/') return new Response(html);
    return new Response(`asset:${url.pathname}`, { status: 200 });
  });
  const installEvent = createEvent();
  worker.handlers.get('install')(installEvent);
  await Promise.all(installEvent.lifetimePromises);

  const cache = await worker.caches.open('kenri-v3');
  assert.ok(await cache.match('/'));
  assert.ok(await cache.match('/_next/static/css/app.css'));
  assert.ok(await cache.match('/_next/static/chunks/app.js'));
  assert.equal(worker.lifecycle.skipWaitingCalled, true);

  const failingWorker = createWorker(async (request) => {
    if (new URL(request.url).pathname === '/kenri.wasm') {
      return new Response('missing', { status: 404 });
    }
    return new Response('ok');
  });
  const failingInstall = createEvent();
  failingWorker.handlers.get('install')(failingInstall);
  await assert.rejects(failingInstall.lifetimePromises[0]);
  assert.equal(failingWorker.lifecycle.skipWaitingCalled, false);
});

test('service worker routes the catalog RPC through POST-aware stale-while-revalidate caching', async () => {
  let offline = false;
  let requestNumber = 0;
  const worker = createWorker(async () => {
    if (offline) throw new Error('offline');
    requestNumber += 1;
    return new Response(`catalog-${requestNumber}`);
  });
  const request = (query = 'housing') =>
    new Request(`${worker.origin}/workspace-api/rest/v1/rpc/search_live_programs`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ query_input: query }),
    });

  const firstEvent = createEvent(request());
  worker.handlers.get('fetch')(firstEvent);
  assert.equal(await (await firstEvent.responsePromise).text(), 'catalog-1');
  await Promise.all(firstEvent.lifetimePromises);

  offline = true;
  const offlineEvent = createEvent(request());
  worker.handlers.get('fetch')(offlineEvent);
  const cachedResponse = await offlineEvent.responsePromise;
  assert.equal(await cachedResponse.text(), 'catalog-1');
  assert.equal(cachedResponse.headers.get('X-Kenri-Cache'), 'hit');
  await Promise.all(offlineEvent.lifetimePromises);

  offline = false;
  const refreshEvent = createEvent(
    new Request(`${worker.origin}/workspace-api/rest/v1/rpc/search_live_programs`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Kenri-Cache-Mode': 'refresh',
      },
      body: JSON.stringify({ query_input: 'housing' }),
    }),
  );
  worker.handlers.get('fetch')(refreshEvent);
  const freshResponse = await refreshEvent.responsePromise;
  assert.equal(await freshResponse.text(), 'catalog-2');
  assert.equal(freshResponse.headers.get('X-Kenri-Cache'), null);
  await Promise.all(refreshEvent.lifetimePromises);

  for (let index = 0; index < 25; index += 1) {
    const event = createEvent(request(`query-${index}`));
    worker.handlers.get('fetch')(event);
    await event.responsePromise;
    await Promise.all(event.lifetimePromises);
  }
  assert.equal(worker.stores.get('kenri-catalog-v2').size, 20);
});

test('service worker refreshes unversioned assets and serves query routes offline', async () => {
  let offline = false;
  let version = 0;
  const worker = createWorker(async (request) => {
    if (offline) throw new Error('offline');
    const url = new URL(request.url);
    if (url.pathname === '/checks.json') {
      version += 1;
      return new Response(`checks-${version}`);
    }
    return new Response(`page:${url.pathname}`);
  });
  const assetRequest = new Request(`${worker.origin}/checks.json`);

  const firstAssetEvent = createEvent(assetRequest);
  worker.handlers.get('fetch')(firstAssetEvent);
  assert.equal(await (await firstAssetEvent.responsePromise).text(), 'checks-1');
  await Promise.all(firstAssetEvent.lifetimePromises);

  const secondAssetEvent = createEvent(assetRequest);
  worker.handlers.get('fetch')(secondAssetEvent);
  assert.equal(await (await secondAssetEvent.responsePromise).text(), 'checks-2');
  await Promise.all(secondAssetEvent.lifetimePromises);

  const onlineNavigation = createEvent(
    { url: `${worker.origin}/programs/detail/?id=first`, method: 'GET', mode: 'navigate' },
  );
  worker.handlers.get('fetch')(onlineNavigation);
  assert.equal(await (await onlineNavigation.responsePromise).text(), 'page:/programs/detail/');
  await Promise.all(onlineNavigation.lifetimePromises);

  offline = true;
  assert.ok(
    worker.stores.get('kenri-v3').has(`${worker.origin}/programs/detail/`),
    JSON.stringify([...worker.stores.get('kenri-v3').keys()]),
  );
  const offlineNavigation = createEvent(
    { url: `${worker.origin}/programs/detail/?id=second`, method: 'GET', mode: 'navigate' },
  );
  worker.handlers.get('fetch')(offlineNavigation);
  assert.equal(await (await offlineNavigation.responsePromise).text(), 'page:/programs/detail/');
  await Promise.all(offlineNavigation.lifetimePromises);
});

test('service worker preserves fresh responses when Cache Storage is unavailable', async () => {
  const worker = createWorker(async () => new Response('fresh response'));
  worker.caches.open = async () => {
    throw new Error('storage unavailable');
  };
  const event = createEvent(new Request(`${worker.origin}/checks.json`));

  worker.handlers.get('fetch')(event);

  assert.equal(await (await event.responsePromise).text(), 'fresh response');
  await Promise.all(event.lifetimePromises);
});

test('sw.js registers required catalog POST caching and a resilient navigation fallback', () => {
  assert.ok(!swSource.includes('self.registration.unregister()'), 'unregister stub must be replaced');
  for (const asset of ['/kenri.wasm', '/kenri-wasm-runtime.js', '/checks.json', '/manifest.webmanifest']) {
    assert.ok(swSource.includes(asset), `sw.js must pre-cache ${asset}`);
  }
  assert.ok(swSource.includes('/workspace-api/rest/v1/workspace_live_programs'));
  assert.ok(swSource.includes('/workspace-api/rest/v1/rpc/search_live_programs'));
  assert.ok(swSource.includes('staleWhileRevalidate'));
  assert.ok(swSource.includes('event.waitUntil'));
});

test('catalog cache helpers save and restore search results for offline fallback', () => {
  const storage = createStorage();
  setWindow({ localStorage: storage }, () => {
    const params = { query: 'housing', region: 'India', hasCheck: true, limit: 9 };
    const sample = sampleResult();

    saveCachedCatalogSearch(params, sample);
    assert.ok(storage.values.has(catalogCacheKey(params)));
    const restored = loadCachedCatalogSearch(params);
    assert.deepEqual(restored, sample);
  });
});

test('catalog cache rejects malformed facets and bounds saved searches', () => {
  const storage = createStorage();
  setWindow({ localStorage: storage }, () => {
    const invalidParams = { query: 'invalid' };
    storage.setItem(
      catalogCacheKey(invalidParams),
      JSON.stringify({
        accessedAt: Date.now(),
        result: { ...sampleResult(), facets: undefined },
      }),
    );
    assert.equal(loadCachedCatalogSearch(invalidParams), null);

    for (let index = 0; index < 25; index += 1) {
      saveCachedCatalogSearch({ query: `query-${index}` }, sampleResult());
    }
    assert.ok(storage.length <= 20);
    assert.equal(loadCachedCatalogSearch({ query: 'query-0' }), null);
    assert.ok(loadCachedCatalogSearch({ query: 'query-24' }));
  });
});

test('catalog cache helpers tolerate blocked localStorage and quota errors', () => {
  const throwingWindow = {};
  Object.defineProperty(throwingWindow, 'localStorage', {
    get() {
      throw new DOMException('Storage blocked', 'SecurityError');
    },
  });
  setWindow(throwingWindow, () => {
    assert.doesNotThrow(() => saveCachedCatalogSearch({}, sampleResult()));
    assert.equal(loadCachedCatalogSearch({}), null);
  });

  const storage = createStorage();
  storage.setItem(catalogCacheKey({ query: 'existing' }), JSON.stringify({
    accessedAt: Date.now(),
    result: sampleResult(),
  }));
  const originalSetItem = storage.setItem;
  let quotaFailures = 0;
  storage.setItem = function (key, value) {
    if (quotaFailures < 1) {
      quotaFailures += 1;
      throw new DOMException('Storage full', 'QuotaExceededError');
    }
    originalSetItem.call(this, key, value);
  };
  setWindow({ localStorage: storage }, () => {
    saveCachedCatalogSearch({ query: 'quota' }, sampleResult());
    assert.ok(storage.values.has(catalogCacheKey({ query: 'quota' })));
  });
});
