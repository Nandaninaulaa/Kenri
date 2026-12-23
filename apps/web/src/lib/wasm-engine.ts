export interface WasmHint {
  field: string;
  change: string;
  value: unknown;
  message_key: string;
  field2?: string;
  change2?: string;
  value2?: unknown;
}

export interface WasmEvalOptions {
  include_hints?: boolean;
}

export interface WasmDecision {
  scheme_id: string;
  version: string;
  status: string;
  as_of: string;
  outcome: "eligible" | "ineligible" | "needs_info" | "not_in_force";
  missing_inputs: string[];
  criteria: Array<{ id: string; result: 0 | 1 | 2 }>;
  hints?: WasmHint[];
  assurance: string;
  rulepack_digest: string;
  decision_digest: string;
}

declare global {
  interface Window {
    Go?: new () => { importObject: WebAssembly.Imports; run(instance: WebAssembly.Instance): void };
    kenriEvaluate?: (
      rulepackJson: string,
      inputsJson: string,
      asOf: string,
      optionsJson?: string,
    ) => string;
    kenriScreen?: (
      rulepacksJson: string,
      jurisdiction: string,
      inputsJson: string,
      asOf: string,
      optionsJson?: string,
    ) => string;
  }
}

let wasmReady: Promise<boolean> | null = null;

/**
 * Lazy-loads kenri.wasm on demand (ADR-0001/ADR-0002). Returns false if WASM
 * assets are unavailable so callers can show an explicit error.
 */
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

/**
 * Evaluates a rulepack locally via window.kenriEvaluate without any network I/O.
 * Returns null if the WASM engine is unavailable or returns an invalid payload.
 */
export function evaluateWithWasm(
  rulepack: unknown,
  answers: Record<string, unknown>,
  asOf: string,
  options?: WasmEvalOptions,
): WasmDecision | null {
  if (typeof window === "undefined" || typeof window.kenriEvaluate !== "function") {
    return null;
  }
  try {
    const raw = window.kenriEvaluate(
      JSON.stringify(rulepack),
      JSON.stringify(answers),
      asOf,
      options ? JSON.stringify(options) : undefined,
    );
    const parsed = JSON.parse(raw) as WasmDecision;
    if (!parsed || typeof parsed !== "object" || typeof parsed.outcome !== "string") {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

/**
 * Screens multiple rulepacks locally via window.kenriScreen without any network I/O.
 * Returns null if the WASM engine is unavailable or returns an invalid payload.
 */
export function screenWithWasm(
  rulepacks: unknown[],
  jurisdiction: string,
  answers: Record<string, unknown>,
  asOf: string,
  options?: WasmEvalOptions,
): WasmDecision[] | null {
  if (typeof window === "undefined" || typeof window.kenriScreen !== "function") {
    return null;
  }
  try {
    const raw = window.kenriScreen(
      JSON.stringify(rulepacks),
      jurisdiction,
      JSON.stringify(answers),
      asOf,
      options ? JSON.stringify(options) : undefined,
    );
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) {
      return null;
    }
    return parsed as WasmDecision[];
  } catch {
    return null;
  }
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
      const trusted = process.env.NEXT_PUBLIC_KENRI_WASM_SHA256;
      if (!trusted) continue;
      const digest = await crypto.subtle.digest("SHA-256", verified.wasm);
      const hex = Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, "0")).join("");
      if (hex === trusted) return { wasm: verified.wasm };
    } catch {
      // Skip altered or untrusted cached data and try the next signed bundle.
    }
  }
  return null;
}