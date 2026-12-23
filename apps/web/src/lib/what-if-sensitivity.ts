import type {
  EligibilityAnswer,
  EligibilityInput,
  EligibilityQuestionBounds,
} from "./eligibility-answers";
import type { WasmDecision } from "./wasm-engine";

const DATE_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;

function isLeapYear(year: number): boolean {
  return year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
}

/** Calendar-strict YYYY-MM-DD check, matching eligibility-answers.ts. */
function isValidEligibilityDate(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const match = DATE_PATTERN.exec(value);
  if (!match) return false;

  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (month < 1 || month > 12 || day < 1) return false;

  const daysInMonth = [
    31,
    isLeapYear(year) ? 29 : 28,
    31,
    30,
    31,
    30,
    31,
    31,
    30,
    31,
    30,
    31,
  ][month - 1];
  return day <= daysInMonth;
}

export type WasmEvaluateFn = (
  rulepackJson: string,
  inputsJson: string,
  asOf: string,
) => string;

export interface RulepackCriterion {
  id?: string;
  description?: string;
  expr?: unknown;
  when?: string;
}

export interface SensitivityRulepack {
  id?: string;
  inputs?: EligibilityInput[];
  parameters?: Record<string, unknown> | unknown[];
  criteria?: RulepackCriterion[];
}

export interface SensitivityQuestion extends EligibilityQuestionBounds {
  label?: string;
  hint?: string;
}

export type SensitivityValue = boolean | number | string;

export interface SensitivityItem {
  inputId: string;
  type: "bool" | "int" | "money" | "date";
  label: string;
  currency?: string;
  currentValue: SensitivityValue | undefined;
  suggestedValue: SensitivityValue;
  thresholdHint?: string;
  currentOutcome: WasmDecision["outcome"];
  counterfactualOutcome: WasmDecision["outcome"];
  changesOutcome: boolean;
  distance: number;
  reason: string;
  curve?: CliffCurve;
}

export interface CliffCurvePoint {
  value: number | string;
  outcome: WasmDecision["outcome"];
}

export interface CliffCurve {
  inputId: string;
  type: "int" | "money" | "date";
  label: string;
  points: CliffCurvePoint[];
  cliffs: Array<{
    fromValue: number | string;
    toValue: number | string;
    fromOutcome: WasmDecision["outcome"];
    toOutcome: WasmDecision["outcome"];
  }>;
}

const VALID_OUTCOMES = new Set<WasmDecision["outcome"]>([
  "eligible",
  "ineligible",
  "needs_info",
  "not_in_force",
]);

const ISO_DATE_IN_TEXT = /\b(\d{4}-\d{2}-\d{2})\b/g;
const NUMBER_IN_TEXT = /(?<![A-Za-z0-9_])(-?\d+(?:\.\d+)?)(?![A-Za-z0-9_])/g;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function collectNumbersFromNode(
  node: unknown,
  parameters: Record<string, unknown>,
  out: Set<number>,
): void {
  if (typeof node === "number" && Number.isSafeInteger(node)) {
    out.add(node);
    return;
  }
  if (typeof node === "string") {
    const paramVal = parameters[node];
    if (typeof paramVal === "number" && Number.isSafeInteger(paramVal)) {
      out.add(paramVal);
    }
    return;
  }
  if (Array.isArray(node)) {
    for (const item of node) collectNumbersFromNode(item, parameters, out);
    return;
  }
  if (isRecord(node)) {
    if (typeof node.param === "string" && typeof parameters[node.param] === "number") {
      const val = parameters[node.param] as number;
      if (Number.isSafeInteger(val)) out.add(val);
    }
    for (const val of Object.values(node)) {
      collectNumbersFromNode(val, parameters, out);
    }
  }
}

function collectDatesFromNode(node: unknown, out: Set<string>): void {
  if (typeof node === "string" && isValidEligibilityDate(node)) {
    out.add(node);
    return;
  }
  if (Array.isArray(node)) {
    for (const item of node) collectDatesFromNode(item, out);
    return;
  }
  if (isRecord(node)) {
    for (const val of Object.values(node)) collectDatesFromNode(val, out);
  }
}

function nodeReferencesInput(node: unknown, inputId: string): boolean {
  if (node === inputId) return true;
  if (Array.isArray(node)) return node.some((item) => nodeReferencesInput(item, inputId));
  if (isRecord(node)) {
    if (node.input === inputId || node.var === inputId || node.ref === inputId) return true;
    return Object.values(node).some((val) => nodeReferencesInput(val, inputId));
  }
  return false;
}

function whenReferencesInput(when: string, inputId: string): boolean {
  const pattern = new RegExp(`(?:^|[^A-Za-z0-9_])${escapeRegExp(inputId)}(?:$|[^A-Za-z0-9_])`);
  return pattern.test(when);
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function resolveParameterMap(
  rulepack: SensitivityRulepack,
  asOf?: string,
): Record<string, unknown> {
  if (isRecord(rulepack.parameters)) return rulepack.parameters;
  if (!Array.isArray(rulepack.parameters)) return {};

  const resolved: Record<string, unknown> = {};
  for (const raw of rulepack.parameters) {
    if (!isRecord(raw) || typeof raw.id !== "string") continue;
    const values = Array.isArray(raw.values) ? raw.values : [];
    let chosen: unknown;
    let bestFrom = "";
    let found = false;
    for (const entry of values) {
      if (!isRecord(entry) || typeof entry.from !== "string") continue;
      if (asOf && entry.from > asOf) continue;
      if (typeof entry.to === "string" && entry.to !== "") {
        // Match the engine: an impossible sunset such as 2026-02-31 does
        // not keep the newer value active, so an older open window can apply.
        if (!isValidEligibilityDate(entry.to)) continue;
        if (asOf && asOf > entry.to) continue;
      }
      if (!found || entry.from > bestFrom) {
        chosen = entry.value;
        bestFrom = entry.from;
        found = true;
      }
    }
    if (found) resolved[raw.id] = chosen;
  }
  return resolved;
}

function asSafeInteger(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isSafeInteger(value)) return value;
  if (typeof value === "string" && /^-?\d+$/.test(value)) {
    const parsed = Number(value);
    if (Number.isSafeInteger(parsed)) return parsed;
  }
  return undefined;
}

/**
 * Extracts integer thresholds directly from the rulepack's criteria AST
 * and parameters without hardcoding any domain-specific values.
 */
export function extractNumericThresholds(
  rulepack: SensitivityRulepack,
  inputId: string,
  bounds?: EligibilityQuestionBounds,
  asOf?: string,
): number[] {
  const parameters = resolveParameterMap(rulepack, asOf);
  const rawThresholds = new Set<number>();

  const criteria = Array.isArray(rulepack.criteria) ? rulepack.criteria : [];
  for (const criterion of criteria) {
    if (!criterion || !isRecord(criterion)) continue;
    const expr = criterion.expr;
    if (expr !== undefined && nodeReferencesInput(expr, inputId)) {
      collectNumbersFromNode(expr, parameters, rawThresholds);
    }
    if (typeof criterion.when === "string" && whenReferencesInput(criterion.when, inputId)) {
      for (const match of criterion.when.matchAll(NUMBER_IN_TEXT)) {
        const parsed = asSafeInteger(match[1]);
        if (parsed !== undefined) rawThresholds.add(parsed);
      }
      for (const [name, value] of Object.entries(parameters)) {
        if (!whenReferencesInput(criterion.when, name)) continue;
        const parsed = asSafeInteger(value);
        if (parsed !== undefined) rawThresholds.add(parsed);
      }
    }
  }

  const candidates = new Set<number>();
  for (const threshold of rawThresholds) {
    for (const candidate of [threshold - 1, threshold, threshold + 1]) {
      if (!Number.isSafeInteger(candidate)) continue;
      if (bounds?.min !== undefined && candidate < bounds.min) continue;
      if (bounds?.max !== undefined && candidate > bounds.max) continue;
      candidates.add(candidate);
    }
  }

  return [...candidates].sort((a, b) => a - b);
}

function utcDate(year: number, month: number, day: number): Date {
  // Date.UTC remaps years 0-99 onto 1900-1999. setUTCFullYear keeps the
  // four-digit year the eligibility validator already accepted.
  const date = new Date(0);
  date.setUTCFullYear(year, month - 1, day);
  return date;
}

function formatUTCDate(date: Date): string {
  return [
    date.getUTCFullYear(),
    date.getUTCMonth() + 1,
    date.getUTCDate(),
  ]
    .map((part, index) => String(part).padStart(index === 0 ? 4 : 2, "0"))
    .join("-");
}

function shiftISODate(value: string, days: number): string | null {
  if (!isValidEligibilityDate(value)) return null;
  const [year, month, day] = value.split("-").map(Number);
  const shifted = utcDate(year, month, day + days);
  const next = formatUTCDate(shifted);
  return isValidEligibilityDate(next) ? next : null;
}

function daysBetween(from: string, to: string): number {
  const [fy, fm, fd] = from.split("-").map(Number);
  const [ty, tm, td] = to.split("-").map(Number);
  return Math.round((utcDate(ty, tm, td).getTime() - utcDate(fy, fm, fd).getTime()) / 86_400_000);
}

function daysInMonth(year: number, month: number): number {
  return [
    31,
    isLeapYear(year) ? 29 : 28,
    31,
    30,
    31,
    30,
    31,
    31,
    30,
    31,
    30,
    31,
  ][month - 1];
}

function shiftISOYears(value: string, years: number): string | null {
  if (!isValidEligibilityDate(value)) return null;
  const [year, month, day] = value.split("-").map(Number);
  const nextYear = year + years;
  if (nextYear < 0 || nextYear > 9999) return null;
  const clampedDay = Math.min(day, daysInMonth(nextYear, month));
  const next = [
    nextYear,
    month,
    clampedDay,
  ]
    .map((part, index) => String(part).padStart(index === 0 ? 4 : 2, "0"))
    .join("-");
  return isValidEligibilityDate(next) ? next : null;
}

function shiftISOMonths(value: string, months: number): string | null {
  if (!isValidEligibilityDate(value)) return null;
  const [year, month, day] = value.split("-").map(Number);
  const total = year * 12 + (month - 1) + months;
  if (total < 0 || total > 9999 * 12 + 11) return null;
  const nextYear = Math.floor(total / 12);
  const nextMonth = (total % 12) + 1;
  const clampedDay = Math.min(day, daysInMonth(nextYear, nextMonth));
  const next = [
    nextYear,
    nextMonth,
    clampedDay,
  ]
    .map((part, index) => String(part).padStart(index === 0 ? 4 : 2, "0"))
    .join("-");
  return isValidEligibilityDate(next) ? next : null;
}

const YEARS_BETWEEN_RULE = /years_between\s*\(\s*([A-Za-z_][A-Za-z0-9_]*)\s*,\s*([A-Za-z_][A-Za-z0-9_]*)\s*\)\s*(>=|<=|>|<|==)\s*(-?\d+)/g;
const MONTHS_BETWEEN_RULE = /months_between\s*\(\s*([A-Za-z_][A-Za-z0-9_]*)\s*,\s*([A-Za-z_][A-Za-z0-9_]*)\s*\)\s*(>=|<=|>|<|==)\s*(-?\d+)/g;

function addAgeBoundaryDates(
  when: string,
  inputId: string,
  asOf: string,
  out: Set<string>,
): void {
  if (!isValidEligibilityDate(asOf)) return;

  for (const match of when.matchAll(YEARS_BETWEEN_RULE)) {
    const left = match[1];
    const right = match[2];
    const op = match[3];
    const threshold = Number(match[4]);
    if (!Number.isSafeInteger(threshold)) continue;
    if (!((left === inputId && right === "as_of") || (left === "as_of" && right === inputId))) continue;

    // years_between(dob, as_of) >= 18 is true on the 18th birthday, which
    // is asOf minus 18 years using the engine's month/day comparison.
    const offsets = op === ">" || op === "<" ? [threshold, threshold + 1] : [threshold];
    for (const years of offsets) {
      const boundary = shiftISOYears(asOf, -years);
      if (boundary) out.add(boundary);
    }
  }

  for (const match of when.matchAll(MONTHS_BETWEEN_RULE)) {
    const left = match[1];
    const right = match[2];
    const op = match[3];
    const threshold = Number(match[4]);
    if (!Number.isSafeInteger(threshold)) continue;
    if (!((left === inputId && right === "as_of") || (left === "as_of" && right === inputId))) continue;
    const offsets = op === ">" || op === "<" ? [threshold, threshold + 1] : [threshold];
    for (const months of offsets) {
      const boundary = shiftISOMonths(asOf, -months);
      if (boundary) out.add(boundary);
    }
  }
}

/**
 * Collects calendar dates that can move a date input across a rule boundary.
 * Parameter from/to dates, ISO dates written in criteria, and the day on
 * either side of the current answer are all included.
 */
export function extractDateThresholds(
  rulepack: SensitivityRulepack,
  inputId: string,
  asOf: string,
  currentValue?: string,
): string[] {
  const rawDates = new Set<string>();
  if (currentValue && isValidEligibilityDate(currentValue)) rawDates.add(currentValue);

  let referenced = false;
  const criteria = Array.isArray(rulepack.criteria) ? rulepack.criteria : [];
  for (const criterion of criteria) {
    if (!criterion || !isRecord(criterion)) continue;
    if (criterion.expr !== undefined && nodeReferencesInput(criterion.expr, inputId)) {
      referenced = true;
      collectDatesFromNode(criterion.expr, rawDates);
    }
    if (typeof criterion.when === "string" && whenReferencesInput(criterion.when, inputId)) {
      referenced = true;
      for (const match of criterion.when.matchAll(ISO_DATE_IN_TEXT)) {
        if (isValidEligibilityDate(match[1])) rawDates.add(match[1]);
      }
      // Age-style rules compare a date input with the evaluation date.
      if (/\bas_of\b/.test(criterion.when) && isValidEligibilityDate(asOf)) {
        rawDates.add(asOf);
      }
      addAgeBoundaryDates(criterion.when, inputId, asOf, rawDates);
    }
  }

  if (referenced) {
    const resolved = resolveParameterMap(rulepack, asOf);
    for (const criterion of criteria) {
      if (!criterion || !isRecord(criterion) || typeof criterion.when !== "string") continue;
      if (!whenReferencesInput(criterion.when, inputId)) continue;
      for (const [name, value] of Object.entries(resolved)) {
        if (!whenReferencesInput(criterion.when, name)) continue;
        if (typeof value === "string" && isValidEligibilityDate(value)) rawDates.add(value);
      }
    }

    const parameters = Array.isArray(rulepack.parameters) ? rulepack.parameters : [];
    for (const raw of parameters) {
      if (!isRecord(raw) || !Array.isArray(raw.values)) continue;
      for (const entry of raw.values) {
        if (!isRecord(entry)) continue;
        if (typeof entry.from === "string" && isValidEligibilityDate(entry.from)) rawDates.add(entry.from);
        if (typeof entry.to === "string" && isValidEligibilityDate(entry.to)) rawDates.add(entry.to);
        if (typeof entry.value === "string" && isValidEligibilityDate(entry.value)) rawDates.add(entry.value);
      }
    }

    if (isRecord(rulepack.parameters)) {
      for (const value of Object.values(rulepack.parameters)) {
        if (typeof value === "string" && isValidEligibilityDate(value)) rawDates.add(value);
      }
    }
  }

  const candidates = new Set<string>();
  for (const date of rawDates) {
    for (const offset of [-1, 0, 1]) {
      const shifted = shiftISODate(date, offset);
      if (shifted) candidates.add(shifted);
    }
  }
  return [...candidates].sort();
}

function safeEvaluate(
  evaluate: WasmEvaluateFn,
  rulepackJson: string,
  answers: Record<string, EligibilityAnswer>,
  asOf: string,
): WasmDecision | null {
  try {
    const raw = evaluate(rulepackJson, JSON.stringify(answers), asOf);
    const parsed = JSON.parse(raw) as WasmDecision;
    if (!parsed || typeof parsed !== "object" || !VALID_OUTCOMES.has(parsed.outcome)) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

export function formatSensitivityValue(
  value: SensitivityValue | undefined,
  type: "bool" | "int" | "money" | "date",
  currency?: string,
): string {
  if (value === undefined) return "Not answered";
  if (type === "bool") return value ? "Yes" : "No";
  if (type === "date") return String(value);
  if (type === "money" && currency) return `${currency} ${value}`;
  return String(value);
}

function curveFromPoints(
  inputId: string,
  type: CliffCurve["type"],
  label: string,
  points: CliffCurvePoint[],
): CliffCurve {
  const cliffs: CliffCurve["cliffs"] = [];
  for (let i = 1; i < points.length; i++) {
    const prev = points[i - 1];
    const next = points[i];
    if (prev.outcome !== next.outcome) {
      cliffs.push({
        fromValue: prev.value,
        toValue: next.value,
        fromOutcome: prev.outcome,
        toOutcome: next.outcome,
      });
    }
  }
  return { inputId, type, label, points, cliffs };
}

/**
 * Builds deterministic cliff-effect curves by re-evaluating one input
 * across nearby thresholds. Date inputs use calendar dates rather than
 * numbers, so a birthday or sunset boundary can be shown as a date.
 */
export function buildCliffEffectCurves({
  rulepack,
  questions,
  answers,
  asOf,
  evaluate,
}: {
  rulepack: SensitivityRulepack;
  questions: Record<string, SensitivityQuestion | undefined>;
  answers: Record<string, EligibilityAnswer>;
  asOf: string;
  evaluate: WasmEvaluateFn;
}): CliffCurve[] {
  const inputs = Array.isArray(rulepack.inputs) ? rulepack.inputs : [];
  if (inputs.length === 0) return [];

  const rulepackJson = JSON.stringify(rulepack);
  const curves: CliffCurve[] = [];

  for (const input of inputs) {
    if (!input || typeof input.id !== "string") continue;
    const question = questions[input.id];
    const label = question?.label ?? input.id;
    const currentRaw = answers[input.id];

    if (input.type === "int" || input.type === "money") {
      const currentValue = typeof currentRaw === "number" && Number.isSafeInteger(currentRaw)
        ? currentRaw
        : undefined;
      const values = new Set(extractNumericThresholds(rulepack, input.id, question, asOf));
      if (currentValue !== undefined) values.add(currentValue);
      const ordered = [...values].sort((a, b) => a - b);
      if (ordered.length === 0) continue;

      const points: CliffCurvePoint[] = [];
      for (const candidate of ordered) {
        const decision = safeEvaluate(
          evaluate,
          rulepackJson,
          { ...answers, [input.id]: candidate },
          asOf,
        );
        if (!decision) continue;
        points.push({ value: candidate, outcome: decision.outcome });
      }
      if (points.length > 0) curves.push(curveFromPoints(input.id, input.type, label, points));
      continue;
    }

    if (input.type === "date") {
      const currentValue = typeof currentRaw === "string" && isValidEligibilityDate(currentRaw)
        ? currentRaw
        : undefined;
      const ordered = extractDateThresholds(rulepack, input.id, asOf, currentValue);
      if (ordered.length === 0) continue;

      const points: CliffCurvePoint[] = [];
      for (const candidate of ordered) {
        const decision = safeEvaluate(
          evaluate,
          rulepackJson,
          { ...answers, [input.id]: candidate },
          asOf,
        );
        if (!decision) continue;
        points.push({ value: candidate, outcome: decision.outcome });
      }
      if (points.length > 0) curves.push(curveFromPoints(input.id, "date", label, points));
    }
  }

  return curves.sort((a, b) => a.inputId.localeCompare(b.inputId));
}

/**
 * Runs deterministic local counterfactual evaluations via the provided
 * WASM evaluator function. Never performs network requests or storage writes.
 */
export function analyzeWhatIfSensitivity({
  rulepack,
  questions,
  answers,
  baselineDecision,
  asOf,
  evaluate,
}: {
  rulepack: SensitivityRulepack;
  questions: Record<string, SensitivityQuestion | undefined>;
  answers: Record<string, EligibilityAnswer>;
  baselineDecision: WasmDecision;
  asOf: string;
  evaluate: WasmEvaluateFn;
}): SensitivityItem[] {
  const inputs = Array.isArray(rulepack.inputs) ? rulepack.inputs : [];
  if (inputs.length === 0) return [];

  const rulepackJson = JSON.stringify(rulepack);
  const items: SensitivityItem[] = [];
  const curves = buildCliffEffectCurves({ rulepack, questions, answers, asOf, evaluate });
  const curveByInput = new Map(curves.map((curve) => [curve.inputId, curve]));

  for (const input of inputs) {
    if (!input || typeof input.id !== "string") continue;
    const question = questions[input.id];
    const label = question?.label ?? input.id;
    const currentRaw = answers[input.id];

    if (input.type === "bool") {
      const currentValue = typeof currentRaw === "boolean" ? currentRaw : undefined;
      const candidates: boolean[] =
        currentValue === undefined ? [true, false] : [!currentValue];

      let best: { candidate: boolean; outcome: WasmDecision["outcome"]; changes: boolean } | null = null;
      for (const candidate of candidates) {
        const nextAnswers: Record<string, EligibilityAnswer> = {
          ...answers,
          [input.id]: candidate,
        };
        const decision = safeEvaluate(evaluate, rulepackJson, nextAnswers, asOf);
        if (!decision) continue;
        const changes = decision.outcome !== baselineDecision.outcome;
        if (!best || (changes && !best.changes)) {
          best = { candidate, outcome: decision.outcome, changes };
        }
      }

      if (!best) continue;
      items.push({
        inputId: input.id,
        type: "bool",
        label,
        currentValue,
        suggestedValue: best.candidate,
        currentOutcome: baselineDecision.outcome,
        counterfactualOutcome: best.outcome,
        changesOutcome: best.changes,
        distance: 0,
        reason: best.changes
          ? `Changing to ${best.candidate ? "Yes" : "No"} changes the result to ${best.outcome}.`
          : `Changing to ${best.candidate ? "Yes" : "No"} keeps the result as ${best.outcome}.`,
      });
      continue;
    }

    if (input.type === "int" || input.type === "money") {
      const currentValue = typeof currentRaw === "number" && Number.isSafeInteger(currentRaw)
        ? currentRaw
        : undefined;
      const candidates = extractNumericThresholds(rulepack, input.id, question, asOf)
        .filter((candidate) => candidate !== currentValue);

      if (candidates.length === 0) continue;

      let bestFlip: { candidate: number; outcome: WasmDecision["outcome"]; distance: number } | null = null;
      let bestAny: { candidate: number; outcome: WasmDecision["outcome"]; distance: number } | null = null;

      for (const candidate of candidates) {
        const nextAnswers: Record<string, EligibilityAnswer> = {
          ...answers,
          [input.id]: candidate,
        };
        const decision = safeEvaluate(evaluate, rulepackJson, nextAnswers, asOf);
        if (!decision) continue;
        const distance = currentValue === undefined ? Number.POSITIVE_INFINITY : Math.abs(candidate - currentValue);
        const changes = decision.outcome !== baselineDecision.outcome;

        if (!bestAny || distance < bestAny.distance) {
          bestAny = { candidate, outcome: decision.outcome, distance };
        }
        if (changes && (!bestFlip || distance < bestFlip.distance)) {
          bestFlip = { candidate, outcome: decision.outcome, distance };
        }
      }

      const chosen = bestFlip ?? bestAny;
      if (!chosen) continue;

      const changesOutcome = chosen.outcome !== baselineDecision.outcome;
      items.push({
        inputId: input.id,
        type: input.type,
        label,
        currency: input.currency,
        currentValue,
        suggestedValue: chosen.candidate,
        thresholdHint: `Rule threshold nearby: ${formatSensitivityValue(chosen.candidate, input.type, input.currency)}`,
        currentOutcome: baselineDecision.outcome,
        counterfactualOutcome: chosen.outcome,
        changesOutcome,
        distance: chosen.distance,
        reason: changesOutcome
          ? `Setting this to ${formatSensitivityValue(chosen.candidate, input.type, input.currency)} changes the result to ${chosen.outcome}.`
          : `Testing ${formatSensitivityValue(chosen.candidate, input.type, input.currency)} keeps the result as ${chosen.outcome}.`,
        curve: curveByInput.get(input.id),
      });
      continue;
    }

    if (input.type === "date") {
      const currentValue = typeof currentRaw === "string" && isValidEligibilityDate(currentRaw)
        ? currentRaw
        : undefined;
      const candidates = extractDateThresholds(rulepack, input.id, asOf, currentValue)
        .filter((candidate) => candidate !== currentValue);

      if (candidates.length === 0) continue;

      let bestFlip: { candidate: string; outcome: WasmDecision["outcome"]; distance: number } | null = null;
      let bestAny: { candidate: string; outcome: WasmDecision["outcome"]; distance: number } | null = null;

      for (const candidate of candidates) {
        const nextAnswers: Record<string, EligibilityAnswer> = {
          ...answers,
          [input.id]: candidate,
        };
        const decision = safeEvaluate(evaluate, rulepackJson, nextAnswers, asOf);
        if (!decision) continue;
        const distance = currentValue === undefined
          ? Number.POSITIVE_INFINITY
          : Math.abs(daysBetween(currentValue, candidate));
        const changes = decision.outcome !== baselineDecision.outcome;

        if (!bestAny || distance < bestAny.distance || (distance === bestAny.distance && candidate < bestAny.candidate)) {
          bestAny = { candidate, outcome: decision.outcome, distance };
        }
        if (changes && (!bestFlip || distance < bestFlip.distance || (distance === bestFlip.distance && candidate < bestFlip.candidate))) {
          bestFlip = { candidate, outcome: decision.outcome, distance };
        }
      }

      const chosen = bestFlip ?? bestAny;
      if (!chosen) continue;

      const changesOutcome = chosen.outcome !== baselineDecision.outcome;
      items.push({
        inputId: input.id,
        type: "date",
        label,
        currentValue,
        suggestedValue: chosen.candidate,
        thresholdHint: `Rule date nearby: ${chosen.candidate}`,
        currentOutcome: baselineDecision.outcome,
        counterfactualOutcome: chosen.outcome,
        changesOutcome,
        distance: chosen.distance,
        reason: changesOutcome
          ? `Setting this to ${chosen.candidate} changes the result to ${chosen.outcome}.`
          : `Testing ${chosen.candidate} keeps the result as ${chosen.outcome}.`,
        curve: curveByInput.get(input.id),
      });
    }
  }

  return items.sort((a, b) => {
    if (a.changesOutcome !== b.changesOutcome) return a.changesOutcome ? -1 : 1;
    if (a.distance !== b.distance) return a.distance - b.distance;
    return a.inputId.localeCompare(b.inputId);
  });
}
