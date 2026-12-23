import type { LiveProgram } from "./cloud-programs";
import type { WasmDecision } from "./wasm-engine";

export type ScreenFn = (
  rulepacks: unknown[],
  jurisdiction: string,
  answers: Record<string, unknown>,
  asOf: string,
) => WasmDecision[] | null;

export type EvaluateFn = (
  rulepack: unknown,
  answers: Record<string, unknown>,
  asOf: string,
) => WasmDecision | null;

export type IncomeBand = "" | "under_16k" | "16_25k" | "25_45k" | "45_90k" | "over_90k";
export type TriAnswer = "" | "yes" | "no";
export type LifeEventId =
  | ""
  | "turning_75"
  | "older_adult"
  | "student"
  | "low_income"
  | "new_parent";
export type ProgramSource = "live" | "builtin";

export interface LifeEventProfile {
  region: string;
  age: string;
  incomeBand: IncomeBand;
  incomeAmount: string;
  student: TriAnswer;
  senior: TriAnswer;
  lifeEvent: LifeEventId;
}

export interface ScreenableQuestion {
  label: string;
  hint?: string;
}

export interface ScreenableProgram {
  id: string;
  slug?: string | null;
  title: string;
  region: string;
  category: string;
  authority: string;
  source: ProgramSource;
  reviewDue: string;
  questions: Record<string, ScreenableQuestion | undefined>;
  rulepack: Record<string, unknown>;
}

export interface MissingInput {
  id: string;
  label: string;
}

export interface ScreenedScheme {
  program: ScreenableProgram;
  decision: WasmDecision;
  missing: MissingInput[];
}

export interface ScreeningError {
  program: ScreenableProgram;
  reason: string;
}

export interface ScreenGroups {
  eligible: ScreenedScheme[];
  needs_info: ScreenedScheme[];
  ineligible: ScreenedScheme[];
  not_in_force: ScreenedScheme[];
}

export interface ScreeningResult {
  groups: ScreenGroups;
  errors: ScreeningError[];
  stale: ScreenableProgram[];
}

export interface ProgramLoaders {
  workspaceConfigured: boolean;
  loadLive: () => Promise<LiveProgram[]>;
  loadChecks: () => Promise<unknown>;
}

export const EMPTY_PROFILE: LifeEventProfile = {
  region: "",
  age: "",
  incomeBand: "",
  incomeAmount: "",
  student: "",
  senior: "",
  lifeEvent: "",
};

export const INCOME_BAND_BOUNDS: Record<
  Exclude<IncomeBand, "">,
  { min: number; max: number }
> = {
  under_16k: { min: 0, max: 15999 },
  "16_25k": { min: 16000, max: 25000 },
  "25_45k": { min: 25000, max: 45000 },
  "45_90k": { min: 45000, max: 90000 },
  over_90k: { min: 90001, max: 1_000_000_000 },
};

const JURISDICTION_TO_REGION: Record<string, string> = {
  UK: "United Kingdom",
  GB: "United Kingdom",
  GBR: "United Kingdom",
  CA: "Canada",
  CAN: "Canada",
  US: "United States",
  USA: "United States",
  IN: "India",
  IND: "India",
  EU: "European Union",
  ZA: "South Africa",
  ZAF: "South Africa",
  SG: "Singapore",
  SGP: "Singapore",
  AU: "Australia",
  AUS: "Australia",
  BR: "Brazil",
  BRA: "Brazil",
};

const AGE_INPUT_IDS = ["age", "applicant_age"] as const;
const INCOME_INPUT_IDS = [
  "annual_family_income",
  "annual_income",
  "income",
  "family_income",
] as const;
const STUDENT_INPUT_IDS = [
  "enrolled",
  "student",
  "is_student",
  "currently_enrolled",
] as const;

const OUTCOMES = new Set(["eligible", "ineligible", "needs_info", "not_in_force"]);
const REVIEW_DATE = /^\d{4}-\d{2}-\d{2}$/;
const LIVE_REVIEW_FALLBACK = "2099-12-31";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function humanizeIdentifier(value: string): string {
  const text = value.replace(/[_-]+/g, " ").trim();
  if (!text) return value;
  return text.charAt(0).toUpperCase() + text.slice(1);
}

export function titleFromSlug(slug: string): string {
  return slug
    .split(/[-_]+/)
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(" ");
}

export function localScreeningDate(now = new Date()): string {
  return [now.getFullYear(), now.getMonth() + 1, now.getDate()]
    .map((part) => String(part).padStart(2, "0"))
    .join("-");
}

export function jurisdictionToRegion(jurisdiction: string): string {
  const code = jurisdiction.trim().toUpperCase();
  return JURISDICTION_TO_REGION[code] ?? jurisdiction.trim();
}

export function schemeIdOf(program: ScreenableProgram): string {
  return typeof program.rulepack.id === "string" && program.rulepack.id
    ? program.rulepack.id
    : program.id;
}

export function isValidReviewDate(value: unknown): value is string {
  return typeof value === "string" && REVIEW_DATE.test(value);
}

export function reviewDueFromRulepack(
  rulepack: Record<string, unknown>,
  manifestDue?: unknown,
): string {
  if (isValidReviewDate(manifestDue)) return manifestDue;
  if (isValidReviewDate(rulepack.review_due)) return rulepack.review_due;
  if (isValidReviewDate(rulepack.review_by)) return rulepack.review_by;
  const provenance = isRecord(rulepack.provenance) ? rulepack.provenance : undefined;
  if (provenance && isValidReviewDate(provenance.review_by)) return provenance.review_by;
  if (provenance && isValidReviewDate(provenance.review_due)) return provenance.review_due;
  return LIVE_REVIEW_FALLBACK;
}

export function isReviewExpired(reviewDue: string, asOf: string): boolean {
  return isValidReviewDate(reviewDue) && isValidReviewDate(asOf) && asOf > reviewDue;
}

export function programHasLiveChecker(program: ScreenableProgram): boolean {
  return program.source === "live";
}

export function applyLifeEventPreset(
  profile: LifeEventProfile,
  lifeEvent: LifeEventId,
): LifeEventProfile {
  const next = { ...profile, lifeEvent };
  if (lifeEvent === "turning_75") {
    return { ...next, age: "75", senior: "yes" };
  }
  if (lifeEvent === "older_adult") {
    return { ...next, senior: "yes" };
  }
  if (lifeEvent === "student") {
    return { ...next, student: "yes" };
  }
  if (lifeEvent === "low_income") {
    return { ...next, incomeBand: "under_16k" };
  }
  return next;
}

export function parseProfileAge(profile: LifeEventProfile): number | undefined {
  const raw = profile.age.trim();
  if (!raw) return undefined;
  const parsed = Number(raw);
  if (!Number.isSafeInteger(parsed) || parsed < 0 || parsed > 130) {
    throw new Error("Please enter a whole age between 0 and 130.");
  }
  return parsed;
}

export function parseExactIncome(profile: LifeEventProfile): number | undefined {
  const raw = profile.incomeAmount.trim();
  if (!raw) return undefined;
  const parsed = Number(raw);
  if (!Number.isSafeInteger(parsed) || parsed < 0) {
    throw new Error("Please enter a whole income amount.");
  }
  return parsed;
}

/**
 * Maps the shared in-tab profile onto common rulepack input IDs.
 * Income bands are not converted to a stand-in amount; exact income is used
 * when provided, otherwise money questions stay unanswered unless both band
 * endpoints produce the same outcome.
 */
export function profileToSharedAnswers(
  profile: LifeEventProfile,
): Record<string, boolean | number> {
  const answers: Record<string, boolean | number> = {};
  const age = parseProfileAge(profile);
  if (age !== undefined) {
    for (const id of AGE_INPUT_IDS) answers[id] = age;
  }
  const income = parseExactIncome(profile);
  if (income !== undefined) {
    for (const id of INCOME_INPUT_IDS) answers[id] = income;
  }
  if (profile.student === "yes" || profile.student === "no") {
    const enrolled = profile.student === "yes";
    for (const id of STUDENT_INPUT_IDS) answers[id] = enrolled;
  }
  return answers;
}

export function declaredRulepackInputs(
  rulepack: Record<string, unknown>,
): Array<{ id: string; type: string }> {
  if (!Array.isArray(rulepack.inputs)) return [];
  const inputs: Array<{ id: string; type: string }> = [];
  for (const item of rulepack.inputs) {
    if (!isRecord(item) || typeof item.id !== "string" || !item.id) continue;
    inputs.push({
      id: item.id,
      type: typeof item.type === "string" ? item.type : "",
    });
  }
  return inputs;
}

export function incomeInputIds(rulepack: Record<string, unknown>): string[] {
  return declaredRulepackInputs(rulepack)
    .filter(
      (input) =>
        (input.type === "money" || input.type === "int" || !input.type) &&
        (INCOME_INPUT_IDS as readonly string[]).includes(input.id),
    )
    .map((input) => input.id);
}

export function mapProfileToRulepackInputs(
  profile: LifeEventProfile,
  rulepack: Record<string, unknown>,
  incomeOverride?: number,
): Record<string, boolean | number> {
  const shared = profileToSharedAnswers(profile);
  if (incomeOverride !== undefined) {
    for (const id of INCOME_INPUT_IDS) shared[id] = incomeOverride;
  }
  const mapped: Record<string, boolean | number> = {};
  for (const input of declaredRulepackInputs(rulepack)) {
    if (!Object.hasOwn(shared, input.id)) continue;
    const value = shared[input.id];
    if (input.type === "bool" && typeof value === "boolean") mapped[input.id] = value;
    else if ((input.type === "int" || input.type === "money") && typeof value === "number") {
      mapped[input.id] = value;
    } else if (!input.type) {
      mapped[input.id] = value;
    }
  }
  return mapped;
}

export function programMatchesSelectedRegion(
  program: ScreenableProgram,
  selectedRegion: string,
): boolean {
  const selected = selectedRegion.trim();
  if (!selected) return true;
  if (regionsMatch(program.region, selected)) return true;

  const jurisdiction =
    typeof program.rulepack.jurisdiction === "string"
      ? program.rulepack.jurisdiction
      : "";
  if (!jurisdiction) return false;
  return regionsMatch(jurisdictionToRegion(jurisdiction), selected) ||
    regionsMatch(jurisdiction, selected);
}

function regionsMatch(left: string, right: string): boolean {
  const a = left.trim().toLowerCase();
  const b = right.trim().toLowerCase();
  if (!a || !b) return false;
  if (a === b) return true;
  const leftRegion = jurisdictionToRegion(left).toLowerCase();
  const rightRegion = jurisdictionToRegion(right).toLowerCase();
  return leftRegion === rightRegion;
}

function liveProgramHasCheck(program: LiveProgram): boolean {
  const rulepack = program.rulepack_spec;
  const questions = program.questions_spec;
  return Boolean(
    rulepack &&
      typeof rulepack.id === "string" &&
      rulepack.id &&
      questions &&
      typeof questions === "object" &&
      !Array.isArray(questions) &&
      Object.keys(questions).length > 0,
  );
}

export function toScreenableFromLive(program: LiveProgram): ScreenableProgram | null {
  if (!liveProgramHasCheck(program) || !program.rulepack_spec) return null;
  return {
    id: program.id,
    slug: program.slug,
    title: program.title,
    region: program.region,
    category: program.category,
    authority: program.authority,
    source: "live",
    reviewDue: reviewDueFromRulepack(program.rulepack_spec),
    questions: program.questions_spec ?? {},
    rulepack: program.rulepack_spec,
  };
}

export function toScreenableFromBuiltin(
  slug: string,
  entry: unknown,
): ScreenableProgram | null {
  if (!isRecord(entry) || !isRecord(entry.rulepack)) return null;
  const rulepack = entry.rulepack;
  if (typeof rulepack.id !== "string" || !rulepack.id) return null;
  const jurisdiction =
    typeof rulepack.jurisdiction === "string" ? rulepack.jurisdiction : "";
  const questions: Record<string, ScreenableQuestion> = {};
  for (const input of declaredRulepackInputs(rulepack)) {
    questions[input.id] = { label: humanizeIdentifier(input.id) };
  }
  return {
    id: slug,
    slug,
    title: titleFromSlug(slug),
    region: jurisdictionToRegion(jurisdiction) || jurisdiction,
    category: "",
    authority: typeof rulepack.authority === "string" ? rulepack.authority : "",
    source: "builtin",
    reviewDue: reviewDueFromRulepack(rulepack, entry.review_due),
    questions,
    rulepack,
  };
}

export function mergeScreenablePrograms(
  live: readonly ScreenableProgram[],
  builtin: readonly ScreenableProgram[],
): ScreenableProgram[] {
  const merged: ScreenableProgram[] = [];
  const seen = new Set<string>();
  for (const program of [...live, ...builtin]) {
    const key = schemeIdOf(program);
    if (seen.has(key)) continue;
    seen.add(key);
    merged.push(program);
  }
  return merged;
}

export async function loadScreenablePrograms(
  loaders: ProgramLoaders,
): Promise<ScreenableProgram[]> {
  let liveError: unknown;
  if (loaders.workspaceConfigured) {
    try {
      const live = (await loaders.loadLive())
        .map(toScreenableFromLive)
        .filter((program): program is ScreenableProgram => program !== null);
      return live;
    } catch (error) {
      liveError = error;
    }
  }

  try {
    const payload = await loaders.loadChecks();
    if (!isRecord(payload)) {
      throw new Error("Unexpected checks manifest.");
    }
    return Object.entries(payload)
      .map(([slug, entry]) => toScreenableFromBuiltin(slug, entry))
      .filter((program): program is ScreenableProgram => program !== null);
  } catch (checksError) {
    throw liveError ?? checksError;
  }
}

export function missingInputsFor(
  program: ScreenableProgram,
  decision: WasmDecision,
): MissingInput[] {
  return (decision.missing_inputs ?? []).map((id) => ({
    id,
    label: program.questions[id]?.label?.trim() || humanizeIdentifier(id),
  }));
}

export function groupScreenedSchemes(items: readonly ScreenedScheme[]): ScreenGroups {
  const groups: ScreenGroups = {
    eligible: [],
    needs_info: [],
    ineligible: [],
    not_in_force: [],
  };
  for (const item of items) {
    if (item.decision.outcome === "eligible") groups.eligible.push(item);
    else if (item.decision.outcome === "needs_info") groups.needs_info.push(item);
    else if (item.decision.outcome === "ineligible") groups.ineligible.push(item);
    else groups.not_in_force.push(item);
  }
  return groups;
}

function isWasmDecision(value: unknown): value is WasmDecision {
  return (
    isRecord(value) &&
    typeof value.scheme_id === "string" &&
    typeof value.outcome === "string" &&
    OUTCOMES.has(value.outcome)
  );
}

function sameDecisionShape(left: WasmDecision, right: WasmDecision): boolean {
  if (left.outcome !== right.outcome) return false;
  const leftMissing = [...(left.missing_inputs ?? [])].sort();
  const rightMissing = [...(right.missing_inputs ?? [])].sort();
  return (
    leftMissing.length === rightMissing.length &&
    leftMissing.every((id, index) => id === rightMissing[index])
  );
}

function uncertainIncomeDecision(
  program: ScreenableProgram,
  asOf: string,
  base?: WasmDecision,
): WasmDecision {
  const missing = incomeInputIds(program.rulepack);
  return {
    scheme_id: schemeIdOf(program),
    version: base?.version ?? "",
    status: base?.status ?? "",
    as_of: asOf,
    outcome: "needs_info",
    missing_inputs: missing.length > 0 ? missing : ["annual_family_income"],
    criteria: base?.criteria ?? [],
    assurance: base?.assurance ?? "self_declared",
    rulepack_digest: base?.rulepack_digest ?? "",
    decision_digest: base?.decision_digest ?? "",
  };
}

function withIncomeAnswers(
  answers: Record<string, boolean | number>,
  amount: number,
): Record<string, boolean | number> {
  const next = { ...answers };
  for (const id of INCOME_INPUT_IDS) next[id] = amount;
  return next;
}

function decisionsByScheme(decisions: WasmDecision[] | null): Map<string, WasmDecision> {
  const mapped = new Map<string, WasmDecision>();
  if (!decisions) return mapped;
  for (const decision of decisions) {
    if (isWasmDecision(decision)) mapped.set(decision.scheme_id, decision);
  }
  return mapped;
}

function evaluateProgram(
  program: ScreenableProgram,
  profile: LifeEventProfile,
  asOf: string,
  evaluate: EvaluateFn | undefined,
  incomeOverride?: number,
): WasmDecision | null {
  if (!evaluate) return null;
  const decision = evaluate(
    program.rulepack,
    mapProfileToRulepackInputs(profile, program.rulepack, incomeOverride),
    asOf,
  );
  return decision && isWasmDecision(decision) ? decision : null;
}

function resolveBandDecision(
  program: ScreenableProgram,
  profile: LifeEventProfile,
  asOf: string,
  low: WasmDecision | undefined,
  high: WasmDecision | undefined,
  evaluate?: EvaluateFn,
): WasmDecision | null {
  const bounds = profile.incomeBand ? INCOME_BAND_BOUNDS[profile.incomeBand] : undefined;
  const needsBand = Boolean(bounds) && incomeInputIds(program.rulepack).length > 0;
  if (!needsBand || !bounds) {
    return low ?? high ?? evaluateProgram(program, profile, asOf, evaluate);
  }

  const lowDecision = low ?? evaluateProgram(program, profile, asOf, evaluate, bounds.min);
  const highDecision = high ?? evaluateProgram(program, profile, asOf, evaluate, bounds.max);
  if (!lowDecision || !highDecision) return null;
  if (sameDecisionShape(lowDecision, highDecision)) return lowDecision;
  return uncertainIncomeDecision(program, asOf, lowDecision);
}

export function screenProgramsLocally(
  programs: readonly ScreenableProgram[],
  profile: LifeEventProfile,
  asOf: string,
  screen: ScreenFn,
  evaluate?: EvaluateFn,
): ScreeningResult {
  const matching = programs.filter((program) =>
    programMatchesSelectedRegion(program, profile.region),
  );
  const stale = matching.filter((program) => isReviewExpired(program.reviewDue, asOf));
  const active = matching.filter((program) => !isReviewExpired(program.reviewDue, asOf));

  if (active.length === 0) {
    return { groups: groupScreenedSchemes([]), errors: [], stale };
  }

  const shared = profileToSharedAnswers(profile);
  const exactIncome = parseExactIncome(profile);
  const useBandEndpoints =
    exactIncome === undefined &&
    Boolean(profile.incomeBand) &&
    active.some((program) => incomeInputIds(program.rulepack).length > 0);

  const decisions = new Map<string, WasmDecision>();
  if (!useBandEndpoints) {
    const screened = decisionsByScheme(
      screen(
        active.map((program) => program.rulepack),
        "",
        shared,
        asOf,
      ),
    );
    for (const [schemeId, decision] of screened) decisions.set(schemeId, decision);
  } else if (profile.incomeBand) {
    const bounds = INCOME_BAND_BOUNDS[profile.incomeBand];
    const low = decisionsByScheme(
      screen(
        active.map((program) => program.rulepack),
        "",
        withIncomeAnswers(shared, bounds.min),
        asOf,
      ),
    );
    const high = decisionsByScheme(
      screen(
        active.map((program) => program.rulepack),
        "",
        withIncomeAnswers(shared, bounds.max),
        asOf,
      ),
    );
    for (const program of active) {
      const resolved = resolveBandDecision(
        program,
        profile,
        asOf,
        low.get(schemeIdOf(program)),
        high.get(schemeIdOf(program)),
        evaluate,
      );
      if (resolved) decisions.set(schemeIdOf(program), resolved);
    }
  }

  const errors: ScreeningError[] = [];
  const items: ScreenedScheme[] = [];
  for (const program of active) {
    let decision = decisions.get(schemeIdOf(program)) ?? null;
    if (!decision) {
      decision = useBandEndpoints
        ? resolveBandDecision(program, profile, asOf, undefined, undefined, evaluate)
        : evaluateProgram(program, profile, asOf, evaluate);
    }
    if (!decision) {
      errors.push({
        program,
        reason: "This program could not be evaluated locally.",
      });
      continue;
    }
    items.push({
      program,
      decision,
      missing: missingInputsFor(program, decision),
    });
  }

  if (items.length === 0 && errors.length === 0 && stale.length === 0) {
    throw new Error("The local screening engine could not return results.");
  }

  return { groups: groupScreenedSchemes(items), errors, stale };
}

export function regionsFromPrograms(programs: readonly ScreenableProgram[]): string[] {
  return [...new Set(programs.map((program) => program.region).filter(Boolean))].sort(
    (left, right) => left.localeCompare(right),
  );
}
