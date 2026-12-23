let enginePromise = null;
let loadedDigest = null;

const runtimeUrl = new URL(
  "./kenri-wasm-runtime.js",
  import.meta.url,
);

const wasmUrl = new URL(
  "./kenri.wasm",
  import.meta.url,
);

const DEFAULT_READY_TIMEOUT_MS = 5000;

function normalizeHexDigest(expected) {
  const trimmed = String(expected).trim().toLowerCase();
  const hex = trimmed.startsWith("sha256:") ? trimmed.slice(7) : trimmed;
  if (!/^[0-9a-f]{64}$/.test(hex)) {
    throw new Error("Invalid expectedSha256 digest format.");
  }
  return hex;
}

async function computeSha256Hex(bytes) {
  if (!globalThis.crypto?.subtle?.digest) {
    return null;
  }
  const hashBuffer = await globalThis.crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(hashBuffer))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

function assertDigestMatches(actual, expected) {
  if (!actual) {
    throw new Error("WASM integrity check failed: loaded engine digest is unavailable.");
  }
  if (actual !== expected) {
    throw new Error("WASM integrity check failed: SHA-256 digest mismatch.");
  }
}

async function waitForEvaluator(timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (typeof globalThis.kenriEvaluate !== "function") {
    if (Date.now() >= deadline) {
      throw new Error("Eligibility engine initialization timed out.");
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  return globalThis.kenriEvaluate;
}

async function initializeEngine(options = {}) {
  const expected = options.expectedSha256
    ? normalizeHexDigest(options.expectedSha256)
    : null;

  if (typeof globalThis.kenriEvaluate === "function") {
    if (expected) {
      assertDigestMatches(loadedDigest, expected);
    }
    return globalThis.kenriEvaluate;
  }

  // Load the Go runtime if it is not already available.
  if (typeof globalThis.Go !== "function") {
    await import(runtimeUrl.href);
  }

  if (typeof globalThis.Go !== "function") {
    throw new Error("Go WASM runtime is unavailable.");
  }

  const go = new globalThis.Go();

  const response = await fetch(wasmUrl.href, {
    credentials: "omit",
    referrerPolicy: "no-referrer",
  });

  if (!response.ok) {
    throw new Error("Could not load the eligibility engine.");
  }

  const bytes = await response.arrayBuffer();
  const actualDigest = await computeSha256Hex(bytes);
  if (expected) {
    if (!globalThis.crypto?.subtle?.digest) {
      throw new Error("Web Crypto API is unavailable for WASM integrity verification.");
    }
    assertDigestMatches(actualDigest, expected);
  }

  const { instance } = await WebAssembly.instantiate(
    bytes,
    go.importObject,
  );

  // Go continues running to expose its JavaScript functions.
  void Promise.resolve(go.run(instance)).catch(() => {
    enginePromise = null;
    loadedDigest = null;
  });

  const timeoutMs =
    typeof options.readyTimeoutMs === "number" && options.readyTimeoutMs > 0
      ? options.readyTimeoutMs
      : DEFAULT_READY_TIMEOUT_MS;

  const evaluator = await waitForEvaluator(timeoutMs);
  loadedDigest = actualDigest;
  return evaluator;
}

export function loadWasmEngine(options = {}) {
  let expected = null;
  if (options.expectedSha256) {
    try {
      expected = normalizeHexDigest(options.expectedSha256);
    } catch (error) {
      return Promise.reject(error);
    }
  }

  if (!enginePromise) {
    enginePromise = initializeEngine(options).catch((error) => {
      enginePromise = null;
      loadedDigest = null;
      throw error;
    });
  }

  if (!expected) {
    return enginePromise;
  }

  return enginePromise.then((evaluator) => {
    assertDigestMatches(loadedDigest, expected);
    return evaluator;
  });
}
