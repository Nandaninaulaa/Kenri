"use client";

import { loadRegionalRulepack } from "../../../lib/vault-idb";
import { VaultPanel } from "./vault-panel";
import { EligibilityReceiptPanel } from "./eligibility-receipt-panel";
import { useEffect, useRef, useState, type FormEvent } from "react";
import { displayDate, type Check } from "../../../lib/programs";
import { ensureWasmEngine, evaluateWithWasm, type WasmDecision } from "../../../lib/wasm-engine";
import { collectEligibilityAnswers, type EligibilityAnswer, type EligibilityInput } from "../../../lib/eligibility-answers";
import {
  analyzeWhatIfSensitivity,
  formatSensitivityValue,
  type SensitivityItem,
  type SensitivityRulepack,
} from "../../../lib/what-if-sensitivity";
import { Icon } from "../../ui-icon";
import { useI18n } from "../../locale-provider";

const outcomeKeys: Record<WasmDecision["outcome"], string> = {
  eligible: "checker.outcome_eligible",
  ineligible: "checker.outcome_ineligible",
  needs_info: "checker.outcome_needs_info",
  not_in_force: "checker.outcome_not_in_force",
};
const resultLabelKeys = [
  "checker.condition_not_met",
  "checker.condition_met",
  "checker.condition_unknown",
];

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

export function EligibilityCheck({ vaultId, program, programTitle, region, check, inlineRulepack }: { vaultId?: string } & {
  program: string;
  programTitle?: string;
  region?: string;
  check: Check;
  inlineRulepack?: Record<string, unknown>;
}) {
  const { t } = useI18n();
  const [published, setPublished] = useState<PublishedCheck>();
  const [loadError, setLoadError] = useState(false);
  const [decision, setDecision] = useState<WasmDecision>();
  const [evaluationError, setEvaluationError] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [answered, setAnswered] = useState(0);
  const [originalAnswers, setOriginalAnswers] = useState<Record<string, EligibilityAnswer> | null>(null);
  const [hypotheticalActive, setHypotheticalActive] = useState(false);
  const [sensitivityItems, setSensitivityItems] = useState<SensitivityItem[]>([]);
  const [whatIfError, setWhatIfError] = useState(false);
  const resultHeading = useRef<HTMLHeadingElement>(null);

  useEffect(() => {
    const controller = new AbortController();
    Promise.all([
      inlineRulepack
        ? Promise.resolve(null)
        : fetch("/checks.json", { signal: controller.signal }).then((response) => {
          if (!response.ok) throw new Error("Could not load checks");
          return response.json();
        }).catch(() => null),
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
      if (controller.signal.aborted) return;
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
    setSensitivityItems([]);
    setWhatIfError(false);
    setHypotheticalActive(false);
  }

  function applyAnswerToForm(form: HTMLFormElement, id: string, value: EligibilityAnswer | undefined) {
    const field = form.elements.namedItem(id);
    if (!field) return;
    if (field instanceof RadioNodeList) {
      const target = value === true ? "yes" : value === false ? "no" : "";
      for (const el of Array.from(field)) {
        if (el instanceof HTMLInputElement) el.checked = el.value === target;
      }
      return;
    }
    if (field instanceof HTMLInputElement) {
      field.value = value === undefined ? "" : String(value);
    }
  }

  function runWhatIfEvaluation(baseAnswers: Record<string, EligibilityAnswer>, baseDecision: WasmDecision, today: string) {
    if (!published || typeof window.kenriEvaluate !== "function") {
      setSensitivityItems([]);
      return;
    }
    try {
      const items = analyzeWhatIfSensitivity({
        rulepack: published.rulepack as SensitivityRulepack,
        questions: check.questions,
        answers: baseAnswers,
        baselineDecision: baseDecision,
        asOf: today,
        evaluate: window.kenriEvaluate,
      });
      setSensitivityItems(items);
      setWhatIfError(false);
    } catch {
      setSensitivityItems([]);
      setWhatIfError(true);
    }
  }

  function tryWhatIfValue(item: SensitivityItem) {
    const form = formRef.current;
    const today = localDate();
    if (!form || !published || typeof window.kenriEvaluate !== "function" || today > published.review_due) {
      setWhatIfError(true);
      return;
    }
    try {
      const currentAnswers = originalAnswers ?? collectEligibilityAnswers(
        published.rulepack.inputs,
        (id) => new FormData(form).get(id),
        check.questions,
      );
      if (!originalAnswers) setOriginalAnswers(currentAnswers);
      const nextAnswers: Record<string, EligibilityAnswer> = {
        ...currentAnswers,
        [item.inputId]: item.suggestedValue,
      };
      const result = evaluateWithWasm(published.rulepack, nextAnswers, today);
      if (!result || !Object.hasOwn(outcomeKeys, result.outcome)) {
        setWhatIfError(true);
        return;
      }
      applyAnswerToForm(form, item.inputId, item.suggestedValue);
      setAnswered([...new FormData(form).values()].filter(Boolean).length);
      setHypotheticalActive(true);
      setDecision(result);
      runWhatIfEvaluation(nextAnswers, result, today);
    } catch {
      setWhatIfError(true);
    }
  }

  function resetToOriginalAnswers() {
    const form = formRef.current;
    const today = localDate();
    if (!form || !published || !originalAnswers) return;
    for (const { id } of published.rulepack.inputs) {
      applyAnswerToForm(form, id, originalAnswers[id]);
    }
    setAnswered([...new FormData(form).values()].filter(Boolean).length);
    setHypotheticalActive(false);
    setWhatIfError(false);
    const result = evaluateWithWasm(published.rulepack, originalAnswers, today);
    if (result && Object.hasOwn(outcomeKeys, result.outcome)) {
      setDecision(result);
      runWhatIfEvaluation(originalAnswers, result, today);
    }
  }

  function updateAnswers(event: FormEvent<HTMLFormElement>) {
    clearResult();
    setOriginalAnswers(null);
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
      const result = evaluateWithWasm(published.rulepack, answers, today);
      if (!result || !Object.hasOwn(outcomeKeys, result.outcome)) throw new Error("Invalid outcome");
      setOriginalAnswers(answers);
      setHypotheticalActive(false);
      setDecision(result);
      runWhatIfEvaluation(answers, result, today);
    } catch {
      setEvaluationError(true);
    }
  }

  return (
    <div>
      <form ref={formRef} className="panel checker" onSubmit={submit} onChange={updateAnswers} onReset={() => { clearResult(); setAnswered(0); }}>
        <header className="checker-header">
          <div>
            <h2>{t("checker.heading")}</h2>
            <p className="muted"><Icon name="shield" /> {t("checker.privacy_note")}</p>
          </div>
          {published?.rulepack.status === "draft" && <span className="tag">{t("checker.draft_badge")}</span>}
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
                  {[["yes", t("checker.yes")], ["no", t("checker.no")], ["", t("checker.not_sure")]].map(([value, label]) => (
                    <label key={value || "unknown"}><input type="radio" name={id} value={value} /><span>{label}</span></label>
                  ))}
                </div>
              </fieldset>
            );
          })}
          <p className="form-hint">{t("checker.optional_hint")}</p>
          <div className="actions">
            <button className="primary" type="submit">{t("checker.submit")} <Icon name="arrow" /></button>
            <button className="secondary" type="reset">{t("checker.clear")}</button>
          </div>
        </fieldset>
        {loadError && <div className="checker-message" role="alert"><p>{t("checker.load_error")}</p><button type="button" className="secondary" onClick={() => { setLoadError(false); setAttempt((value) => value + 1); }}>{t("checker.retry")}</button></div>}
        {expired && <p className="checker-message" role="status">{t("checker.expired")}</p>}
        {!published && !loadError && <p className="checker-message" role="status">{t("checker.loading")}</p>}
        {evaluationError && <p className="checker-message" role="alert">{t("checker.eval_error")}</p>}
      </form>

      <VaultPanel
        key={check.id}
        formRef={formRef}
        checkId={`${vaultId ?? program}:${check.id}`}
        programTitle={programTitle}
        inputIds={published?.rulepack.inputs.map(({ id }) => id) ?? []}
        ready={Boolean(published) && !expired}
        onRestore={(count) => { clearResult(); setAnswered(count); }}
      />

      <section aria-live="polite" aria-atomic="true">
        {decision && (
          <div className="panel result" data-outcome={decision.outcome}>
            <p className="eyebrow">{hypotheticalActive ? t("checker.hypothetical_eyebrow") : t("checker.result_eyebrow")}</p>
            <h2 ref={resultHeading} tabIndex={-1}>{t(outcomeKeys[decision.outcome])}</h2>
            {hypotheticalActive && (
              <p className="checker-message" role="status">
                Viewing a hypothetical change evaluated locally in your browser.
                {" "}<button type="button" className="secondary" onClick={resetToOriginalAnswers}>Reset to original answers</button>
              </p>
            )}
            {decision.criteria?.length > 0 && (
              <ul className="criteria">
                {decision.criteria.map((item) => <li key={item.id}><strong>{t(resultLabelKeys[item.result])}</strong>{check.criteria[item.id] ?? item.id}</li>)}
              </ul>
            )}
            {decision.missing_inputs?.length > 0 && (
              <div className="missing-answers"><h3>{t("checker.missing_heading")}</h3><ul>{decision.missing_inputs.map((id) => <li key={id}>{check.questions[id]?.label ?? id}</li>)}</ul></div>
            )}
            <p>{t("checker.final_decision_note")}</p>
            <p className="source-date">Rule {decision.version} · {decision.status} · {displayDate(decision.as_of)}</p>
          </div>
        )}
      </section>
      {decision && (
        <section className="panel" aria-label="What-If sensitivity explorer">
          <header className="checker-header">
            <div>
              <h3>What-If sensitivity explorer</h3>
              <p className="muted">Deterministic local counterfactual checks using kenri.wasm. Nothing leaves this device.</p>
            </div>
            {hypotheticalActive && (
              <button type="button" className="secondary" onClick={resetToOriginalAnswers}>
                Reset to original answers
              </button>
            )}
          </header>
          {whatIfError && <p className="checker-message" role="alert">Could not run a hypothetical comparison for this rule.</p>}
          {!whatIfError && sensitivityItems.length === 0 && (
            <p className="muted">No numeric or boolean threshold adjustments were detected for this rulepack.</p>
          )}
          {sensitivityItems.length > 0 && (
            <ul className="criteria" aria-label="Boundary sensitivity scenarios">
              {sensitivityItems.map((item) => (
                <li key={item.inputId}>
                  <strong>{item.changesOutcome ? "Changes outcome" : "No outcome change"}</strong>
                  <div>
                    <p>{item.label}</p>
                    <p className="muted">
                      Current: {formatSensitivityValue(item.currentValue, item.type, item.currency)}
                      {" · "}If changed to: {formatSensitivityValue(item.suggestedValue, item.type, item.currency)}
                      {item.thresholdHint ? ` · ${item.thresholdHint}` : ""}
                    </p>
                    <p className="muted">
                      Result if changed: {t(outcomeKeys[item.counterfactualOutcome])}
                    </p>
                  </div>
                  <button
                    type="button"
                    className="secondary"
                    onClick={() => tryWhatIfValue(item)}
                    aria-label={`Try hypothetical value ${formatSensitivityValue(item.suggestedValue, item.type, item.currency)} for ${item.label}`}
                  >
                    Try this value
                  </button>
                </li>
              ))}
            </ul>
          )}
        </section>
      )}
      {decision && <EligibilityReceiptPanel key={`${decision.scheme_id}:${decision.decision_digest}`} decision={decision} />}
    </div>
  );
}
