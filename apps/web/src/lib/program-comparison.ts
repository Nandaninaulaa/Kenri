import type { LiveProgram } from "./cloud-programs";

export type ComparableRequirementType = "bool" | "int" | "money" | "date" | "unknown";

export interface ComparableRequirement {
  id: string;
  label: string;
  type: ComparableRequirementType;
  hint?: string;
  min?: number;
  max?: number;
  currency?: string;
}

export interface ComparableProgram {
  key: string;
  title: string;
  region?: string;
  authority?: string;
  description?: string;
  source?: string;
  reviewDate?: string;
  requirements: ComparableRequirement[];
  available: boolean;
}

export interface ComparisonRequirementCell {
  present: boolean;
  label?: string;
  type?: ComparableRequirementType;
  hint?: string;
  min?: number;
  max?: number;
  currency?: string;
}

export interface ComparisonRequirementRow {
  id: string;
  label: string;
  type: ComparableRequirementType;
  status: "matching" | "differs";
  values: ComparisonRequirementCell[];
}

export interface ProgramComparisonResult {
  programs: ComparableProgram[];
  requirementRows: ComparisonRequirementRow[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function normalizeType(value: unknown): ComparableRequirementType {
  if (value === "bool" || value === "int" || value === "money" || value === "date") {
    return value;
  }
  return "unknown";
}

function extractReviewDate(live?: LiveProgram): string | undefined {
  if (!live) return undefined;
  const spec = live.rulepack_spec;
  if (isRecord(spec)) {
    const provenance = spec.provenance;
    if (isRecord(provenance) && typeof provenance.review_by === "string" && provenance.review_by.trim()) {
      return provenance.review_by.trim();
    }
    if (typeof spec.review_by === "string" && spec.review_by.trim()) {
      return spec.review_by.trim();
    }
  }
  if (typeof live.published_at === "string" && live.published_at.trim()) {
    return live.published_at.slice(0, 10);
  }
  return undefined;
}

/**
 * Normalizes a saved program entry into a comparison-ready shape,
 * tolerating missing or incomplete metadata without throwing.
 */
export function buildComparableProgram(key: string, live?: LiveProgram): ComparableProgram {
  if (!live) {
    return {
      key,
      title: "Listing unavailable",
      requirements: [],
      available: false,
    };
  }

  const questions = isRecord(live.questions_spec) ? live.questions_spec : {};
  const spec = isRecord(live.rulepack_spec) ? live.rulepack_spec : {};
  const rawInputs = Array.isArray(spec.inputs) ? spec.inputs : [];

  const requirements: ComparableRequirement[] = [];
  const seen = new Set<string>();

  for (const input of rawInputs) {
    if (!isRecord(input) || typeof input.id !== "string" || !input.id) continue;
    const id = input.id;
    seen.add(id);
    const q = isRecord(questions[id]) ? questions[id] : undefined;
    requirements.push({
      id,
      label: typeof q?.label === "string" && q.label.trim() ? q.label.trim() : id,
      type: normalizeType(input.type),
      hint: typeof q?.hint === "string" && q.hint.trim() ? q.hint.trim() : undefined,
      min: typeof q?.min === "number" ? q.min : undefined,
      max: typeof q?.max === "number" ? q.max : undefined,
      currency: typeof input.currency === "string" && input.currency.trim() ? input.currency.trim() : undefined,
    });
  }

  // Include any questions not listed in rulepack_spec.inputs so nothing is silently hidden.
  for (const [id, rawQuestion] of Object.entries(questions)) {
    if (seen.has(id) || !isRecord(rawQuestion)) continue;
    requirements.push({
      id,
      label: typeof rawQuestion.label === "string" && rawQuestion.label.trim() ? rawQuestion.label.trim() : id,
      type: "unknown",
      hint: typeof rawQuestion.hint === "string" && rawQuestion.hint.trim() ? rawQuestion.hint.trim() : undefined,
      min: typeof rawQuestion.min === "number" ? rawQuestion.min : undefined,
      max: typeof rawQuestion.max === "number" ? rawQuestion.max : undefined,
    });
  }

  return {
    key,
    title: live.title || "Untitled program",
    region: live.region || undefined,
    authority: live.authority || undefined,
    description: live.description || undefined,
    source: typeof live.source === "string" && /^https:\/\//.test(live.source) ? live.source : undefined,
    reviewDate: extractReviewDate(live),
    requirements,
    available: true,
  };
}

function cellSignature(cell: ComparisonRequirementCell): string {
  if (!cell.present) return "MISSING";
  return JSON.stringify({
    type: cell.type ?? "unknown",
    min: cell.min ?? null,
    max: cell.max ?? null,
    currency: cell.currency ?? null,
  });
}

export function formatRequirementCell(cell: ComparisonRequirementCell): string {
  if (!cell.present) return "Not required";
  const parts: string[] = [];
  if (cell.type === "bool") parts.push("Boolean (Yes/No)");
  else if (cell.type === "money") parts.push(cell.currency ? `Money (${cell.currency})` : "Money");
  else if (cell.type === "int") parts.push("Number");
  else if (cell.type === "date") parts.push("Date");
  else parts.push("Criterion");

  if (cell.min !== undefined && cell.max !== undefined) {
    parts.push(`Range ${cell.min}–${cell.max}`);
  } else if (cell.min !== undefined) {
    parts.push(`Min ${cell.min}`);
  } else if (cell.max !== undefined) {
    parts.push(`Max ${cell.max}`);
  }
  return parts.join(" · ");
}

/**
 * Aligns eligibility requirements across selected programs and marks each row
 * as matching or differing.
 */
export function comparePrograms(programs: ComparableProgram[]): ProgramComparisonResult {
  const rowOrder: string[] = [];
  const meta = new Map<string, { label: string; type: ComparableRequirementType }>();

  for (const program of programs) {
    for (const req of program.requirements) {
      if (!meta.has(req.id)) {
        rowOrder.push(req.id);
        meta.set(req.id, { label: req.label, type: req.type });
      }
    }
  }

  const requirementRows: ComparisonRequirementRow[] = rowOrder.map((id) => {
    const info = meta.get(id)!;
    const values: ComparisonRequirementCell[] = programs.map((program) => {
      const req = program.requirements.find((item) => item.id === id);
      if (!req) return { present: false };
      return {
        present: true,
        label: req.label,
        type: req.type,
        hint: req.hint,
        min: req.min,
        max: req.max,
        currency: req.currency,
      };
    });

    const signatures = new Set(values.map(cellSignature));
    const status = programs.length >= 2 && signatures.size === 1 ? "matching" : "differs";

    return {
      id,
      label: info.label,
      type: info.type,
      status,
      values,
    };
  });

  return { programs, requirementRows };
}
