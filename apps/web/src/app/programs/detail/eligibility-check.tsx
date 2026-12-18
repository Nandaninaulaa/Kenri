"use client";

import { VaultPanel } from "./vault-panel";
import { useEffect, useRef, useState, type FormEvent } from "react";
import { displayDate, type Check } from "../../../lib/programs";
import { ensureWasmEngine, type WasmDecision } from "../../../lib/wasm-engine";
import { loadRegionalRulepack } from "../../../lib/vault-idb";
import { collectEligibilityAnswers, type EligibilityInput } from "../../../lib/eligibility-answers";
import { Icon } from "../../ui-icon";

const outcomes: Record<WasmDecision["outcome"], string> = {
  eligible: "Your answers meet the conditions checked here",
  ineligible: "Your answers fall outside the conditions checked here",
  needs_info: "More information would help",
  not_in_force: "This rule version does not cover today's date",
};
const resultLabels = ["Condition not met", "Condition met", "Unknown"];

type Input = EligibilityInput;
type PublishedCheck = {
  rulepack: { id: string; status: string; inputs: Input[] };
  review_due: string;
};

function localDate() {
  const now = new Date();
  return [now.getFullYear(), now.getMonth() + 1, now.getDate()]
    .map((part) => String(part).padStart(2, "0")).join("-");
}

export function EligibilityCheck({ vaultId, program, region, check, inlineRulepack }: { vaultId?: string } & {
  program: string;
  region?: string;
  check: Check;
  inlineRulepack?: Record<string, unknown>;
}) {
  const [published, setPublished] = useState<PublishedCheck>();
  const [loadError, setLoadError] = useState(false);
  const [decision, setDecision] = useState<WasmDecision>();
  const [evaluationError, setEvaluationError] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [answered, setAnswered] = useState(0);
  const resultHeading = useRef<HTMLHeadingElement>(null);

  useEffect(() => {
    const controller = new AbortController();
    Promise.all([
      inlineRulepack
        ? Promise.resolve(null)
        : fetch("/checks.json", { signal: controller.signal }).then((response) => {
          if (!response.ok) throw new Error("Could not load checks");
          return response.json();
        }),
      ensureWasmEngine(),
    ]).then(async ([manifest, engineReady]) => {
      if (controller.signal.aborted) return;
      const inlineMeta = inlineRulepack as { provenance?: { review_by?: unknown }; review_by?: unknown } | undefined;
      const inlineReviewDue = typeof inlineMeta?.provenance?.review_by === "string"
        ? inlineMeta.provenance.review_by
        : typeof inlineMeta?.review_by === "string"
          ? inlineMeta.review_by
          : "2099-12-31";
      const regional = await loadRegionalRulepack(program, region).catch(() => null);
      const current: PublishedCheck | undefined = regional
        ? { rulepack: regional.spec as PublishedCheck["rulepack"], review_due: regional.reviewDue }
        : inlineRulepack
          ? {
            rulepack: inlineRulepack as PublishedCheck["rulepack"],
            review_due: inlineReviewDue,
          }
          : (manifest?.[program] as PublishedCheck | undefined);
      if (!engineReady || current?.rulepack?.id !== check.id || !/^\d{4}-\d{2}-\d{2}$/.test(current.review_due) ||
          !Array.isArray(current.rulepack.inputs) || current.rulepack.inputs.some(({ id }) => !Object.hasOwn(check.questions, id))) {
        throw new Error("Could not load the selected checker");
      }
      setPublished(current);
    }).catch(() => {
      if (!controller.signal.aborted) setLoadError(true);
    });
    return () => controller.abort("cleanup");
  }, [program, region, check.id, inlineRulepack, check.questions, attempt]);

  const formRef = useRef<HTMLFormElement>(null);

  useEffect(() => {
    if (decision) resultHeading.current?.focus();
  }, [decision]);

  const expired = published !== undefined && localDate() > published.review_due;

  function clearResult() {
    setDecision(undefined);
    setEvaluationError(false);
  }

  function updateAnswers(event: FormEvent<HTMLFormElement>) {
    clearResult();
    setAnswered([...new FormData(event.currentTarget).values()].filter(Boolean).length);
  }

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    clearResult();

    const today = localDate();
    if (!published || !window.kenriEvaluate || today > published.review_due) {
      setEvaluationError(true);
      return;
    }

    const form = new FormData(event.currentTarget);

    try {
      const answers = collectEligibilityAnswers(
        published.rulepack.inputs,
        (id) => form.get(id),
        check.questions,
      );
      const result = JSON.parse(window.kenriEvaluate(JSON.stringify(published.rulepack), JSON.stringify(answers), today)) as WasmDecision;
      if (!Object.hasOwn(outcomes, result.outcome)) throw new Error("Invalid outcome");
      setDecision(result);
    } catch {
      setEvaluationError(true);
    }
  }

  return (
    <div>
      <form ref={formRef} className="panel checker" onSubmit={submit} onChange={updateAnswers} onReset={() => { clearResult(); setAnswered(0); }}>
        <header className="checker-header">
          <div>
            <h2>Check your circumstances</h2>
            <p className="muted"><Icon name="shield" /> Answers stay on this device.</p>
          </div>
          {published?.rulepack.status === "draft" && <span className="tag">Draft check</span>}
        </header>
        {published && !expired && (
          <div className="completion">
            <label htmlFor="answer-progress">{answered} of {published.rulepack.inputs.length} answered</label>
            <progress id="answer-progress" max={published.rulepack.inputs.length} value={answered} />
          </div>
        )}
        <fieldset className="question-list" disabled={!published || expired}>
          {published?.rulepack.inputs.map(({ id, type, currency }) => {
            const question = check.questions[id];
            if (!question) return null;
            const hintId = question.hint ? `hint-${id}` : undefined;
            if (type === "int" || type === "money") return (
              <label className="question numeric-question" key={id}>
                {question.label}{type === "money" ? (currency ? ` (${currency}, whole units)` : " (whole units)") : ""}
                {question.hint && <small id={hintId}>{question.hint}</small>}
                <input name={id} type="number" min={question.min} max={question.max} step="1" inputMode="numeric" autoComplete="off" aria-describedby={hintId} placeholder={type === "money" ? "Enter amount" : "Enter number"} />
              </label>
            );
            if (type === "date") return (
              <label className="question numeric-question" key={id}>
                {question.label}
                {question.hint && <small id={hintId}>{question.hint}</small>}
                <input name={id} type="date" autoComplete="off" aria-describedby={hintId} />
              </label>
            );
            if (type !== "bool") return null;
            return (
              <fieldset className="question" key={id} aria-describedby={hintId}>
                <legend>{question.label}</legend>
                {question.hint && <small id={hintId}>{question.hint}</small>}
                <div className="answer-options">
                  {[["yes", "Yes"], ["no", "No"], ["", "Not sure"]].map(([value, label]) => (
                    <label key={label}><input type="radio" name={id} value={value} /><span>{label}</span></label>
                  ))}
                </div>
              </fieldset>
            );
          })}
          <p className="form-hint">You can leave any answer blank.</p>
          <div className="actions">
            <button className="primary" type="submit">Check eligibility <Icon name="arrow" /></button>
            <button className="secondary" type="reset">Clear answers</button>
          </div>
        </fieldset>
        {loadError && <div className="checker-message" role="alert"><p>The checker could not load. You can retry or continue to the official guidance.</p><button type="button" className="secondary" onClick={() => { setLoadError(false); setAttempt((value) => value + 1); }}>Retry loading</button></div>}
        {expired && <p className="checker-message" role="status">This check is due for review. Use the official guidance for current conditions.</p>}
        {!published && !loadError && <p className="checker-message" role="status">Loading the eligibility checker…</p>}
        {evaluationError && <p className="checker-message" role="alert">The checker could not return a result. Try again or use the official guidance.</p>}
      </form>

      <VaultPanel
        key={check.id}
        formRef={formRef}
        checkId={`${vaultId ?? program}:${check.id}`}
        inputIds={published?.rulepack.inputs.map(({ id }) => id) ?? []}
        ready={Boolean(published) && !expired}
        onRestore={(count) => { clearResult(); setAnswered(count); }}
      />

      <section aria-live="polite" aria-atomic="true">
        {decision && (
          <div className="panel result" data-outcome={decision.outcome}>
            <p className="eyebrow">Your result</p>
            <h2 ref={resultHeading} tabIndex={-1}>{outcomes[decision.outcome]}</h2>
            {decision.criteria?.length > 0 && (
              <ul className="criteria">
                {decision.criteria.map((item) => <li key={item.id}><strong>{resultLabels[item.result]}</strong>{check.criteria[item.id] ?? item.id}</li>)}
              </ul>
            )}
            {decision.missing_inputs?.length > 0 && (
              <div className="missing-answers"><h3>Answers that could change this result</h3><ul>{decision.missing_inputs.map((id) => <li key={id}>{check.questions[id]?.label ?? id}</li>)}</ul></div>
            )}
            <p>The issuing agency makes the final decision.</p>
            <p className="source-date">Rule {decision.version} · {decision.status} · {displayDate(decision.as_of)}</p>
          </div>
        )}
      </section>
    </div>
  );
}
