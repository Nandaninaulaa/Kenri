"use client";

import type { SupabaseClient } from "@supabase/supabase-js";
import { useEffect, useRef, useState, type ChangeEvent } from "react";
import {
  draftSchemeWithAI,
  extractMetadataFromText,
  parseBulkInput,
  type AiProvider,
  type BulkSchemeRow,
} from "../../lib/byok-ai";
import { ensureWasmEngine, validateAiRulepackSpec, type WasmDecision } from "../../lib/wasm-engine";

export type RuleOperator = ">=" | "<=" | ">" | "<" | "==";
export type RuleKind = "require" | "exclude" | "verify";

export interface CriteriaRule {
  id: string;
  label: string;
  type: "bool" | "int";
  minAgeOrVal: number;
  expectedBool: boolean;
  operator?: RuleOperator;
  kind?: RuleKind;
  min?: number;
  max?: number;
}

const BULK_CSV_TEMPLATE = [
  "title,region,category,authority,source,description,evidence",
  '"Sample Public Support Grant","Global","Income & savings","Official Agency","https://example.gov/support","Financial assistance for qualifying residents meeting income thresholds.","Verified from official program guidance; review annual income cap."',
].join("\n");

const BULK_JSON_TEMPLATE = JSON.stringify(
  [
    {
      title: "Sample Public Support Grant",
      region: "Global",
      category: "Income & savings",
      authority: "Official Agency",
      source: "https://example.gov/support",
      description: "Financial assistance for qualifying residents meeting income thresholds.",
      evidence: "Verified from official program guidance; review annual income cap.",
    },
  ],
  null,
  2,
);

function downloadTemplate(filename: string, mime: string, content: string) {
  const blob = new Blob([content], { type: mime });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  link.click();
  URL.revokeObjectURL(url);
}

export function buildSpecsFromRules(slug: string, rules: CriteriaRule[]) {
  if (rules.length === 0) return { questions_spec: {}, rulepack_spec: {} };
  const cleanSlug = (slug || "custom-scheme").toLowerCase().replace(/[^a-z0-9-]+/g, "-");
  const questions_spec: Record<string, { label: string; min?: number; max?: number }> = {};
  const inputs: Array<{ id: string; type: "bool" | "int" }> = [];
  const criteria: Array<{ id: string; description: string; kind: RuleKind; when?: string }> = [];
  const seenIds = new Set<string>();

  for (const r of rules) {
    const id = r.id.trim().toLowerCase().replace(/[^a-z0-9_]+/g, "_");
    if (!id || seenIds.has(id)) continue;
    seenIds.add(id);

    const qMeta: { label: string; min?: number; max?: number } = {
      label: r.label.trim() || id,
    };
    if (r.type === "int") {
      if (typeof r.min === "number" && Number.isFinite(r.min)) qMeta.min = r.min;
      if (typeof r.max === "number" && Number.isFinite(r.max)) qMeta.max = r.max;
    }
    questions_spec[id] = qMeta;
    inputs.push({ id, type: r.type });

    const kind: RuleKind = r.kind ?? "require";
    const op: RuleOperator = r.operator ?? ">=";
    if (kind === "verify") {
      criteria.push({
        id: `verify_${id}`,
        description: r.label.trim() || id,
        kind: "verify",
      });
    } else {
      criteria.push({
        id: `check_${id}`,
        description: r.label.trim() || id,
        kind,
        when: r.type === "int" ? `${id} ${op} ${r.minAgeOrVal}` : `${id} == ${r.expectedBool ? "true" : "false"}`,
      });
    }
  }

  return {
    questions_spec,
    rulepack_spec: {
      id: `community.${cleanSlug}`,
      version: "0.1.0",
      status: "draft",
      effective: { from: "2026-01-01", to: "2099-12-31" },
      provenance: { review_by: "2099-12-31" },
      inputs,
      criteria,
    },
  };
}

export function WorkspaceTools({
  client,
  onApplyDraft,
  onBulkDone,
}: {
  client: SupabaseClient;
  onApplyDraft: (draft: Partial<BulkSchemeRow>) => void;
  onBulkDone: (summary: { submitted: number; skipped: number }) => void;
}) {
  const [tab, setTab] = useState<"ai" | "bulk" | "url" | "rules">("ai");
  const [provider, setProvider] = useState<AiProvider>("gemini");
  const [apiKey, setApiKey] = useState("");
  const [sourceUrl, setSourceUrl] = useState("");
  const [sourceNotes, setSourceNotes] = useState("");
  const [bulkText, setBulkText] = useState("");
  const [bulkPreview, setBulkPreview] = useState<{ validCount: number; errors: string[] } | null>(null);
  const [rules, setRules] = useState<CriteriaRule[]>([
    { id: "resident", label: "Does the applicant live in the qualifying region?", type: "bool", minAgeOrVal: 0, expectedBool: true, operator: ">=", kind: "require" },
  ]);
  const [ruleSlug, setRuleSlug] = useState("custom-scheme");
  const [sampleAnswers, setSampleAnswers] = useState<Record<string, string>>({});
  const [dryRunResult, setDryRunResult] = useState<WasmDecision | null>(null);
  const testSeqRef = useRef(0);
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState("");
  const [error, setError] = useState("");

  function updateRules(next: CriteriaRule[]) {
    testSeqRef.current += 1;
    setDryRunResult(null);
    setRules(next);
  }

  function updateRuleSlug(next: string) {
    testSeqRef.current += 1;
    setDryRunResult(null);
    setRuleSlug(next);
  }

  function updateSampleAnswer(id: string, value: string) {
    testSeqRef.current += 1;
    setDryRunResult(null);
    setSampleAnswers((prev) => ({ ...prev, [id]: value }));
  }

  useEffect(() => {
    try {
      const savedProvider = (sessionStorage.getItem("kenri-byok-provider") as AiProvider | null) ?? "gemini";
      setProvider(savedProvider);
    } catch { /* Ignore storage restrictions. */ }
  }, []);

  function updateKey(nextKey: string, nextProvider: AiProvider) {
    setApiKey(nextKey);
    setProvider(nextProvider);
    try {
      sessionStorage.setItem("kenri-byok-provider", nextProvider);
    } catch { /* Ignore storage restrictions. */ }
  }

  async function runAiDraft() {
    setBusy(true); setError(""); setStatus("");
    try {
      const draft = await draftSchemeWithAI({ provider, apiKey, sourceUrl, sourceNotes });
      const validation = await validateAiRulepackSpec(draft.rulepack_spec);
      if (!validation.valid) {
        setError(`AI-generated rulepack was not attached: ${validation.warnings.join(" ")}`);
        return;
      }
      onApplyDraft(draft);
      setStatus("AI rulepack validated by Go WASM and loaded into the proposal editor below.");
    } catch (err) {
      setError(err instanceof Error ? err.message : "AI drafting failed.");
    } finally {
      setBusy(false);
    }
  }

  function runUrlExtract() {
    setError(""); setStatus("");
    try {
      const extracted = extractMetadataFromText(sourceUrl, sourceNotes);
      onApplyDraft(extracted);
      setStatus("Metadata extracted into the proposal editor below.");
    } catch (err) {
      setError(err instanceof Error ? err.message : "URL extraction failed.");
    }
  }

  async function handleFileUpload(event: ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0];
    if (!file) return;
    setBulkText(await file.text());
    setBulkPreview(null);
  }

  function previewBulkRows() {
    setError(""); setStatus("");
    const { valid, errors } = parseBulkInput(bulkText);
    setBulkPreview({ validCount: valid.length, errors });
  }

  async function submitBulk(submitImmediately: boolean) {
    setBusy(true); setError(""); setStatus("");
    try {
      const { valid, errors } = parseBulkInput(bulkText);
      if (errors.length > 0 && valid.length === 0) {
        setError(errors[0]);
        return;
      }
      const res = await client.rpc("workspace_bulk_submit", { items: valid, submit_immediately: submitImmediately });
      if (res.error) throw new Error(res.error.message);
      setStatus(`Submitted ${res.data} scheme(s).${errors.length ? ` Skipped ${errors.length} invalid row(s).` : ""}`);
      setBulkText("");
      setBulkPreview(null);
      onBulkDone({ submitted: Number(res.data ?? 0), skipped: errors.length });
    } catch (err) {
      setError(err instanceof Error ? err.message : "Bulk import failed.");
    } finally {
      setBusy(false);
    }
  }

  function applyRulesToEditor() {
    setError(""); setStatus("");
    const normalized = rules.map((r) => r.id.trim().toLowerCase().replace(/[^a-z0-9_]+/g, "_")).filter(Boolean);
    const unique = new Set(normalized);
    if (unique.size !== normalized.length) {
      setError("Each condition must have a unique Input ID.");
      return;
    }
    const specs = buildSpecsFromRules(ruleSlug, rules);
    onApplyDraft({ slug: ruleSlug, ...specs });
    setStatus("Interactive eligibility questions and rules attached to the current draft.");
  }

  async function testRulesInWasm() {
    setError(""); setStatus(""); setDryRunResult(null);
    const seq = ++testSeqRef.current;
    const { rulepack_spec } = buildSpecsFromRules(ruleSlug, rules);
    try {
      const ready = await ensureWasmEngine();
      if (seq !== testSeqRef.current) return;
      if (!ready || !window.kenriEvaluate) {
        setError("Go WebAssembly engine could not load in this tab.");
        return;
      }
      const answers: Record<string, number | boolean> = {};
      for (const r of rules) {
        const id = r.id.trim().toLowerCase().replace(/[^a-z0-9_]+/g, "_");
        const raw = sampleAnswers[id];
        if (!id || !raw) continue;
        if (r.type === "int") {
          const parsed = Number(raw);
          if (Number.isFinite(parsed)) answers[id] = Math.trunc(parsed);
        } else if (raw === "true" || raw === "false") {
          answers[id] = raw === "true";
        }
      }
      const today = new Date().toISOString().slice(0, 10);
      const rawOutput = window.kenriEvaluate(JSON.stringify(rulepack_spec), JSON.stringify(answers), today);
      const parsed = JSON.parse(rawOutput) as Partial<WasmDecision> & { error?: unknown };
      if (seq !== testSeqRef.current) return;
      if (typeof parsed?.error === "string" && parsed.error) {
        setError(`WASM evaluation error: ${parsed.error}`);
        return;
      }
      const validOutcomes = new Set(["eligible", "ineligible", "needs_info", "not_in_force"]);
      if (
        !parsed ||
        typeof parsed.outcome !== "string" ||
        !validOutcomes.has(parsed.outcome) ||
        !Array.isArray(parsed.missing_inputs) ||
        !Array.isArray(parsed.criteria)
      ) {
        setError("WASM evaluator returned an unexpected decision shape.");
        return;
      }
      setDryRunResult(parsed as WasmDecision);
    } catch (err) {
      if (seq !== testSeqRef.current) return;
      setError(err instanceof Error ? err.message : "WASM evaluation failed.");
    }
  }

  return (
    <section className="panel workspace-tools" aria-labelledby="workspace-tools-heading">
      <h2 id="workspace-tools-heading">Multi-method scheme builder</h2>
      <p>Create schemes with your own AI key (browser-only), bulk CSV/JSON upload, URL extraction, or custom eligibility rules.</p>
      <div className="actions workspace-tabs" role="tablist" aria-label="Creation methods">
        <button type="button" role="tab" aria-selected={tab === "ai"} className={tab === "ai" ? "primary" : "secondary"} onClick={() => setTab("ai")}>BYOK AI Assistant</button>
        <button type="button" role="tab" aria-selected={tab === "bulk"} className={tab === "bulk" ? "primary" : "secondary"} onClick={() => setTab("bulk")}>Bulk CSV / JSON</button>
        <button type="button" role="tab" aria-selected={tab === "url"} className={tab === "url" ? "primary" : "secondary"} onClick={() => setTab("url")}>URL Extractor</button>
        <button type="button" role="tab" aria-selected={tab === "rules"} className={tab === "rules" ? "primary" : "secondary"} onClick={() => setTab("rules")}>Eligibility Rules</button>
      </div>

      {tab === "ai" && (
        <div className="workspace-fields">
          <div className="workspace-fields-row">
            <label>AI Provider
              <select value={provider} onChange={(e) => updateKey(apiKey, e.target.value as AiProvider)}>
                <option value="gemini">Google Gemini (gemini-2.5-flash)</option>
                <option value="openai">OpenAI (gpt-4o-mini)</option>
                <option value="anthropic">Anthropic (claude-3-5-haiku)</option>
              </select>
            </label>
            <label>Your API Key (kept in memory for this tab only)
              <input type="password" value={apiKey} onChange={(e) => updateKey(e.target.value, provider)} placeholder="Paste your personal API key…" />
            </label>
          </div>
          <label>Official HTTPS URL
            <input type="url" value={sourceUrl} onChange={(e) => setSourceUrl(e.target.value)} placeholder="https://..." />
          </label>
          <label>Guidance text or notes
            <textarea rows={4} value={sourceNotes} onChange={(e) => setSourceNotes(e.target.value)} placeholder="Paste eligibility rules from the official page…" />
          </label>
          <div className="actions">
            <button type="button" className="primary" disabled={busy} onClick={() => void runAiDraft()}>Generate scheme with AI</button>
            {apiKey && <button type="button" className="secondary" onClick={() => updateKey("", provider)}>Clear API key</button>}
          </div>
        </div>
      )}

      {tab === "bulk" && (
        <div className="workspace-fields">
          <div className="actions">
            <button type="button" className="secondary" onClick={() => downloadTemplate("kenri-schemes-template.csv", "text/csv;charset=utf-8", BULK_CSV_TEMPLATE)}>Download CSV template</button>
            <button type="button" className="secondary" onClick={() => downloadTemplate("kenri-schemes-template.json", "application/json;charset=utf-8", BULK_JSON_TEMPLATE)}>Download JSON template</button>
          </div>
          <label>Upload CSV or JSON file
            <input type="file" accept=".csv,.json,text/csv,application/json" onChange={(e) => void handleFileUpload(e)} />
          </label>
          <label>Or paste CSV / JSON rows (headers: title,region,category,authority,source,description,evidence)
            <textarea rows={6} value={bulkText} onChange={(e) => { setBulkText(e.target.value); setBulkPreview(null); }} placeholder='[{"title":"...","region":"...","category":"...","authority":"...","source":"https://...","description":"...","evidence":"..."}]' />
          </label>
          <div className="actions">
            <button type="button" className="secondary" disabled={busy} onClick={previewBulkRows}>Validate preview</button>
            <button type="button" className="primary" disabled={busy} onClick={() => void submitBulk(true)}>Bulk submit for review</button>
            <button type="button" className="secondary" disabled={busy} onClick={() => void submitBulk(false)}>Save all as drafts</button>
          </div>
          {bulkPreview && (
            <div className="checker-message" role="status">
              <p><strong>{bulkPreview.validCount}</strong> valid row(s), <strong>{bulkPreview.errors.length}</strong> error(s).</p>
              {bulkPreview.errors.length > 0 && (
                <ul>{bulkPreview.errors.slice(0, 10).map((msg, i) => <li key={i}>{msg}</li>)}</ul>
              )}
            </div>
          )}
        </div>
      )}

      {tab === "url" && (
        <div className="workspace-fields">
          <label>Official HTTPS URL
            <input type="url" value={sourceUrl} onChange={(e) => setSourceUrl(e.target.value)} placeholder="https://..." />
          </label>
          <label>Paste page title on first line and guidance summary below
            <textarea rows={4} value={sourceNotes} onChange={(e) => setSourceNotes(e.target.value)} placeholder="Program Title&#10;Summary of eligibility conditions..." />
          </label>
          <button type="button" className="primary" onClick={runUrlExtract}>Extract metadata to editor</button>
        </div>
      )}

      {tab === "rules" && (
        <div className="workspace-fields">
          <label>Scheme slug (used for rulepack ID)
            <input value={ruleSlug} onChange={(e) => updateRuleSlug(e.target.value)} placeholder="e.g. winter-fuel-payment" />
          </label>
          {rules.map((r, idx) => (
            <div key={idx} className="panel workspace-rule-card filters">
              <label>Input ID <input value={r.id} onChange={(e) => updateRules(rules.map((x, i) => i === idx ? { ...x, id: e.target.value } : x))} /></label>
              <label>Question <input value={r.label} onChange={(e) => updateRules(rules.map((x, i) => i === idx ? { ...x, label: e.target.value } : x))} /></label>
              <label>Criterion kind
                <select value={r.kind ?? "require"} onChange={(e) => updateRules(rules.map((x, i) => i === idx ? { ...x, kind: e.target.value as RuleKind } : x))}>
                  <option value="require">Require</option>
                  <option value="exclude">Exclude</option>
                  <option value="verify">Verify checklist</option>
                </select>
              </label>
              <label>Type
                <select value={r.type} onChange={(e) => updateRules(rules.map((x, i) => i === idx ? { ...x, type: e.target.value as "bool" | "int" } : x))}>
                  <option value="bool">Yes / No</option>
                  <option value="int">Number</option>
                </select>
              </label>
              {r.type === "int" ? (
                <>
                  <label>Operator
                    <select value={r.operator ?? ">="} onChange={(e) => updateRules(rules.map((x, i) => i === idx ? { ...x, operator: e.target.value as RuleOperator } : x))}>
                      <option value=">=">&gt;=</option>
                      <option value="<=">&lt;=</option>
                      <option value=">">&gt;</option>
                      <option value="<">&lt;</option>
                      <option value="==">==</option>
                    </select>
                  </label>
                  <label>Threshold
                    <input type="number" value={r.minAgeOrVal} onChange={(e) => updateRules(rules.map((x, i) => i === idx ? { ...x, minAgeOrVal: Number(e.target.value) || 0 } : x))} />
                  </label>
                  <label>Min bound
                    <input type="number" value={r.min ?? ""} placeholder="Optional" onChange={(e) => updateRules(rules.map((x, i) => i === idx ? { ...x, min: e.target.value === "" ? undefined : Number(e.target.value) } : x))} />
                  </label>
                  <label>Max bound
                    <input type="number" value={r.max ?? ""} placeholder="Optional" onChange={(e) => updateRules(rules.map((x, i) => i === idx ? { ...x, max: e.target.value === "" ? undefined : Number(e.target.value) } : x))} />
                  </label>
                </>
              ) : (
                <label>Expected answer
                  <select value={r.expectedBool ? "true" : "false"} onChange={(e) => updateRules(rules.map((x, i) => i === idx ? { ...x, expectedBool: e.target.value === "true" } : x))}>
                    <option value="true">Yes</option>
                    <option value="false">No</option>
                  </select>
                </label>
              )}
              {rules.length > 1 && (
                <button type="button" className="secondary" onClick={() => updateRules(rules.filter((_, i) => i !== idx))}>Remove</button>
              )}
            </div>
          ))}
          <div className="actions">
            <button type="button" className="secondary" onClick={() => {
              const existing = new Set(rules.map((r) => r.id.trim().toLowerCase().replace(/[^a-z0-9_]+/g, "_")).filter(Boolean));
              let nextNum = rules.length + 1;
              while (existing.has(`q_${nextNum}`)) nextNum += 1;
              updateRules([...rules, { id: `q_${nextNum}`, label: "New condition", type: "bool", minAgeOrVal: 0, expectedBool: true, operator: ">=", kind: "require" }]);
            }}>Add condition</button>
            <button type="button" className="secondary" onClick={() => void testRulesInWasm()}>Test in WASM</button>
            <button type="button" className="primary" onClick={applyRulesToEditor}>Attach rules to draft</button>
          </div>
          <div className="checker-message">
            <p><strong>Sample answers for live WASM test</strong></p>
            <div className="filters">
              {rules.map((r, idx) => {
                const id = r.id.trim().toLowerCase().replace(/[^a-z0-9_]+/g, "_");
                if (!id) return null;
                return r.type === "int" ? (
                  <label key={`${id}-${idx}`}>{id}
                    <input type="number" value={sampleAnswers[id] ?? ""} onChange={(e) => updateSampleAnswer(id, e.target.value)} />
                  </label>
                ) : (
                  <label key={`${id}-${idx}`}>{id}
                    <select value={sampleAnswers[id] ?? ""} onChange={(e) => updateSampleAnswer(id, e.target.value)}>
                      <option value="">Unset</option>
                      <option value="true">Yes</option>
                      <option value="false">No</option>
                    </select>
                  </label>
                );
              })}
            </div>
            {dryRunResult && (
              <p role="status">WASM outcome: <strong>{dryRunResult.outcome}</strong> (missing: {dryRunResult.missing_inputs.length ? dryRunResult.missing_inputs.join(", ") : "none"})</p>
            )}
          </div>
        </div>
      )}

      {status && <p className="checker-message" role="status">{status}</p>}
      {error && <p className="checker-message" role="alert">{error}</p>}
    </section>
  );
}
