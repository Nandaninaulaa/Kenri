export interface WasmDecision {
  scheme_id: string;
  version: string;
  status: string;
  as_of: string;
  outcome: "eligible" | "ineligible" | "needs_info" | "not_in_force";
  missing_inputs: string[];
  criteria: Array<{ id: string; result: 0 | 1 | 2 }>;
  assurance: string;
  rulepack_digest: string;
  decision_digest: string;
}

declare global {
  interface Window {
    Go?: new () => { importObject: WebAssembly.Imports; run(instance: WebAssembly.Instance): void };
    kenriEvaluate?: (rulepackJson: string, inputsJson: string, asOf: string) => string;
  }
}

let wasmReady: Promise<boolean> | null = null;

export async function ensureWasmEngine(): Promise<boolean> {
  if (typeof window === "undefined") return false;
  if (typeof window.kenriEvaluate === "function") return true;
  if (wasmReady) return wasmReady;

  wasmReady = (async () => {
    try {
      if (!window.Go) return false;
      const go = new window.Go();
      let bytes: ArrayBuffer | null = null;
      try {
        const regional = await loadRegionalBundleForEngine();
        bytes = regional?.wasm ?? null;
      } catch {
        // IndexedDB may be unavailable; the normal asset path remains available.
      }
      if (!bytes) {
        const response = await fetch("/kenri.wasm");
        if (!response.ok) return false;
        bytes = await response.arrayBuffer();
      }
      const { instance } = await WebAssembly.instantiate(bytes, go.importObject);
      void go.run(instance);
      return typeof window.kenriEvaluate === "function";
    } catch {
      return false;
    }
  })();
  const ready = await wasmReady;
  if (!ready) wasmReady = null;
  return ready;
}

async function loadRegionalBundleForEngine(): Promise<{ wasm: ArrayBuffer } | null> {
  const [{ listRegionalBundles }, { verifyRegionalBundle }] = await Promise.all([
    import('./vault-idb'),
    import('./bundle-verify'),
  ]);
  const bundles = await listRegionalBundles();
  for (const cached of bundles.sort((a, b) => b.verifiedAt - a.verifiedAt)) {
    try {
      const verified = await verifyRegionalBundle(cached.original);
      return { wasm: verified.wasm };
    } catch {
      // Skip altered or untrusted cached data and try the next signed bundle.
    }
  }
  return null;
}