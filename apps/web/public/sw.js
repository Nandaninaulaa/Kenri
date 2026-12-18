const CACHE_NAME = "kenri-v3";
const CATALOG_CACHE_NAME = "kenri-catalog-v2";
const CATALOG_CACHE_LIMIT = 20;

const CORE_ASSETS = [
  "/manifest.webmanifest",
  "/icon-192.png",
  "/icon-512.png",
  "/kenri.wasm",
  "/kenri-wasm-runtime.js",
  "/checks.json",
];

function shellDependencies(html) {
  const dependencies = new Set();
  const pattern = /(?:src|href)\s*=\s*(["'])(.*?)\1/g;

  for (const match of html.matchAll(pattern)) {
    const url = new URL(match[2], self.location.origin);
    if (
      url.origin === self.location.origin &&
      url.pathname.startsWith("/_next/static/") &&
      /\.(?:css|js)$/.test(url.pathname)
    ) {
      dependencies.add(url.pathname);
    }
  }

  return [...dependencies];
}

self.addEventListener("install", (event) => {
  event.waitUntil(
    (async () => {
      const cache = await caches.open(CACHE_NAME);
      const shell = await fetch("/");
      if (!shell.ok) throw new Error("Unable to precache the app shell.");

      const html = await shell.clone().text();
      await cache.put("/", shell);
      await cache.addAll([...CORE_ASSETS, ...shellDependencies(html)]);
      await self.skipWaiting();
    })(),
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    (async () => {
      const keep = new Set([CACHE_NAME, CATALOG_CACHE_NAME]);
      const keys = await caches.keys();
      await Promise.all(keys.filter((key) => !keep.has(key)).map((key) => caches.delete(key)));
      await self.clients.claim();
    })(),
  );
});

function offlineResponse(contentType = "application/json") {
  return new Response(
    contentType === "text/html"
      ? "The app is unavailable offline. Open it online once to save the app shell."
      : JSON.stringify({ error: "Offline" }),
    {
      status: 503,
      headers: { "Content-Type": `${contentType}; charset=utf-8` },
    },
  );
}

function markCachedResponse(response) {
  const headers = new Headers(response.headers);
  headers.set("X-Kenri-Cache", "hit");
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

function saveResponse(cacheName, key, response, maxEntries = 0) {
  if (!response.ok) return Promise.resolve();
  const copy = response.clone();
  return caches
    .open(cacheName)
    .then((cache) => cache.put(key, copy))
    .then(async () => {
      if (maxEntries === 0) return;
      const cache = await caches.open(cacheName);
      const keys = await cache.keys();
      await Promise.all(
        keys
          .slice(0, Math.max(0, keys.length - maxEntries))
          .map((oldKey) => cache.delete(oldKey)),
      );
    })
    .catch(() => undefined);
}

function staleWhileRevalidate(event, request, cacheName, keyPromise = Promise.resolve(request)) {
  const resolvedKeyPromise = Promise.resolve(keyPromise).catch(() => null);
  const cachedPromise = Promise.all([
    caches.open(cacheName).catch(() => null),
    resolvedKeyPromise,
  ])
    .then(([cache, key]) => (cache && key ? cache.match(key) : null))
    .catch(() => null);
  const updatePromise = fetch(request)
    .then(async (response) => {
      const cachedResponse = response.ok ? response.clone() : response;
      const key = await resolvedKeyPromise;
      if (key) {
        await saveResponse(
          cacheName,
            key,
            cachedResponse,
            cacheName === CATALOG_CACHE_NAME ? CATALOG_CACHE_LIMIT : 0,
        );
      }
      return response;
    })
    .catch(() => null);

  event.waitUntil(updatePromise.then(() => undefined));
  return cachedPromise.then((cached) =>
    cached
      ? markCachedResponse(cached)
      : updatePromise.then((response) => response ?? offlineResponse()),
  );
}

function cacheFirst(event, request, cacheName) {
  const cachedPromise = caches
    .open(cacheName)
    .then((cache) => cache.match(request))
    .catch(() => null);
  const responsePromise = cachedPromise.then((cached) => cached ?? fetch(request));
  const cacheWritePromise = responsePromise.then(async (response) => {
    if (!response.ok) return;
    await saveResponse(cacheName, request, response);
  });

  event.waitUntil(cacheWritePromise.catch(() => undefined));
  return responsePromise.catch(async () => {
    try {
      return (await cachedPromise) ?? offlineResponse();
    } catch {
      return offlineResponse();
    }
  });
}

function networkFirst(event, request, cacheName, keyPromise = Promise.resolve(request)) {
  const resolvedKeyPromise = Promise.resolve(keyPromise).catch(() => null);
  const responsePromise = fetch(request);
  const cacheWritePromise = responsePromise.then(async (response) => {
    if (!response.ok) return;
    const key = await resolvedKeyPromise;
    if (key) await saveResponse(cacheName, key, response);
  });

  event.waitUntil(cacheWritePromise.catch(() => undefined));
  return responsePromise.catch(async () => {
    try {
      const cache = await caches.open(cacheName);
      const key = await resolvedKeyPromise;
      const cached = key ? await cache.match(key) : null;
      return cached ? markCachedResponse(cached) : offlineResponse();
    } catch {
      return offlineResponse();
    }
  });
}

function navigationKey(request) {
  const url = new URL(request.url);
  url.search = "";
  url.hash = "";
  return new Request(url);
}

function navigation(event, request) {
  const key = navigationKey(request);
  const responsePromise = fetch(request);
  const cacheWritePromise = responsePromise.then(async (response) => {
    if (!response.ok) return;
    await saveResponse(CACHE_NAME, key, response);
  });

  event.waitUntil(cacheWritePromise.catch(() => undefined));
  return responsePromise.catch(async () => {
    try {
      const cache = await caches.open(CACHE_NAME);
      return (await cache.match(key)) ?? (await cache.match("/")) ?? offlineResponse("text/html");
    } catch {
      return offlineResponse("text/html");
    }
  });
}

async function postCacheKey(request) {
  const body = await request.clone().text();
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(body));
  const hash = [...new Uint8Array(digest)]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
  return new Request(`${self.location.origin}/__kenri_cache__/catalog-search/${hash}`);
}

self.addEventListener("fetch", (event) => {
  const { request } = event;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;

  if (
    request.method === "POST" &&
    url.pathname === "/workspace-api/rest/v1/rpc/search_live_programs"
  ) {
    if (request.headers.get("X-Kenri-Cache-Mode") === "refresh") {
      event.respondWith(
        networkFirst(event, request, CATALOG_CACHE_NAME, postCacheKey(request)),
      );
      return;
    }

    event.respondWith(
      staleWhileRevalidate(event, request, CATALOG_CACHE_NAME, postCacheKey(request)),
    );
    return;
  }

  if (request.method !== "GET") return;

  if (url.pathname.startsWith("/workspace-api/rest/v1/workspace_live_programs")) {
    event.respondWith(staleWhileRevalidate(event, request, CATALOG_CACHE_NAME));
    return;
  }

  if (url.pathname.startsWith("/_next/static/")) {
    event.respondWith(cacheFirst(event, request, CACHE_NAME));
    return;
  }

  if (
    url.pathname === "/kenri.wasm" ||
    url.pathname === "/kenri-wasm-runtime.js" ||
    url.pathname === "/checks.json" ||
    url.pathname === "/manifest.webmanifest"
  ) {
    event.respondWith(networkFirst(event, request, CACHE_NAME));
    return;
  }

  if (url.pathname === "/programs/detail/" || url.pathname.startsWith("/programs/detail/")) {
    event.respondWith(staleWhileRevalidate(event, request, CACHE_NAME, navigationKey(request)));
    return;
  }

  if (request.mode === "navigate") {
    event.respondWith(navigation(event, request));
  }
});
