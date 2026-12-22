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
      const resp = await fetch("/kenri.wasm");
      if (!resp.ok) return false;
      const bytes = await resp.arrayBuffer();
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

/**
 * Treat BYOK model output as untrusted. Validate the rulepack's runtime shape
 * before invoking Go WASM with empty, non-personal test inputs. Never fall
 * back to attaching an unchecked AI rulepack if the engine is unavailable.
 */
export async function validateAiRulepackSpec(
  spec: unknown,
): Promise<{ valid: boolean; warnings: string[] }> {
  const fail = (warning: string) => ({ valid: false, warnings: [warning] });
  const object = (value: unknown): value is Record<string, unknown> =>
    value !== null && typeof value === "object" && !Array.isArray(value);
  const nonempty = (value: unknown): value is string =>
    typeof value === "string" && value.trim().length > 0;
  const validDate = (value: unknown): value is string => {
    if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
    const date = new Date(value + "T00:00:00Z");
    return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value;
  };

  if (!object(spec)) return fail("AI did not provide a rulepack_spec object.");
  if (JSON.stringify(spec).length > 65536) return fail("AI rulepack_spec exceeds the 64 KiB workspace limit.");
  if (spec.schema_version !== 1) return fail("AI rulepack_spec.schema_version must be 1.");
  if (!nonempty(spec.id) || !nonempty(spec.version) || !/^\d+\.\d+\.\d+$/.test(spec.version)) {
    return fail("AI rulepack requires a non-empty id and a semantic version.");
  }
  if (spec.status !== "draft") return fail('AI rulepack status must be "draft".');
  if (!nonempty(spec.jurisdiction) || !nonempty(spec.authority)) {
    return fail("AI rulepack requires jurisdiction and authority.");
  }
  if (!object(spec.effective) || !validDate(spec.effective.from) ||
      (spec.effective.to !== undefined && spec.effective.to !== null && !validDate(spec.effective.to)) ||
      (typeof spec.effective.to === "string" && spec.effective.to < spec.effective.from)) {
    return fail("AI rulepack requires valid effective.from/to dates in YYYY-MM-DD order.");
  }
  if (!Array.isArray(spec.inputs) || !Array.isArray(spec.criteria) || spec.criteria.length === 0) {
    return fail("AI rulepack requires inputs and at least one criterion.");
  }

  const ids = new Set<string>();
  for (const input of spec.inputs) {
    if (!object(input) || !nonempty(input.id) ||
        !["bool", "int", "decimal", "money", "date", "enum", "string", "text"].includes(String(input.type)) ||
        ids.has(input.id)) {
      return fail("AI rulepack has an invalid or duplicate input id/type.");
    }
    ids.add(input.id);
  }

  const criterionIds = new Set<string>();
  for (const criterion of spec.criteria) {
    if (!object(criterion) || !nonempty(criterion.id) ||
        !["require", "exclude", "verify"].includes(String(criterion.kind)) ||
        criterionIds.has(criterion.id)) {
      return fail('AI criterion needs a unique id and kind "require", "exclude" or "verify".');
    }
    if (criterion.kind !== "verify" && !nonempty(criterion.when)) {
      return fail(`AI criterion "${criterion.id}" needs a non-empty when expression.`);
    }
    if (criterion.when !== undefined && typeof criterion.when !== "string") {
      return fail(`AI criterion "${criterion.id}" has an invalid when expression.`);
    }
    criterionIds.add(criterion.id);
  }

  if (!(await ensureWasmEngine()) || typeof window.kenriEvaluate !== "function") {
    return fail("Go WASM validation is unavailable. The AI draft was not attached; reload and try again.");
  }

  try {
    // The rulepack's own effective start date ensures criteria are evaluated
    // rather than short-circuited as not_in_force. No citizen answers are used.
    const raw = window.kenriEvaluate(JSON.stringify(spec), "{}", spec.effective.from);
    const decision: unknown = JSON.parse(raw);
    if (!object(decision)) return fail("Go WASM returned an invalid validation result.");
    if (nonempty(decision.error)) {
      return fail(`Go WASM rejected the AI rulepack: ${decision.error.slice(0, 240)}`);
    }
    if (!["eligible", "ineligible", "needs_info"].includes(String(decision.outcome)) ||
        !Array.isArray(decision.criteria) || !Array.isArray(decision.missing_inputs)) {
      return fail("Go WASM did not return a valid in-force evaluation result.");
    }
    const missing = decision.missing_inputs.find((id: unknown) => typeof id !== "string" || !ids.has(id));
    if (missing !== undefined) {
      return fail("AI rulepack expressions reference undeclared inputs.");
    }
    return { valid: true, warnings: [] };
  } catch {
    return fail("Go WASM could not evaluate the AI rulepack.");
  }
}
