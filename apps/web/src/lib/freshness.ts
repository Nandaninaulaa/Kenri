export type FreshnessStatus = "fresh" | "due_soon" | "recheck";

export interface FreshnessBadge {
  status: FreshnessStatus;
  label: "Fresh" | "Review due soon" | "Re-check official source";
}

export const DUE_SOON_DAYS = 30;

const ISO_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

function parseUtcDayMs(value: string): number | null {
  const match = ISO_DATE_RE.exec(value.trim());
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const ms = Date.UTC(year, month - 1, day);
  const check = new Date(ms);
  if (
    check.getUTCFullYear() !== year ||
    check.getUTCMonth() !== month - 1 ||
    check.getUTCDate() !== day
  ) {
    return null;
  }
  return ms;
}

function todayUtcIso(): string {
  const now = new Date();
  return [
    now.getUTCFullYear(),
    String(now.getUTCMonth() + 1).padStart(2, "0"),
    String(now.getUTCDate()).padStart(2, "0"),
  ].join("-");
}

/**
 * Resolves the first non-blank review date candidate from top-level program
 * metadata and rulepack_spec (preserving review_by precedence over review_due).
 */
export function resolveReviewDate(program: {
  review_by?: string | null;
  rulepack_spec?: Record<string, unknown>;
}): string | null {
  const spec = program.rulepack_spec as
    | {
        review_by?: unknown;
        review_due?: unknown;
        provenance?: { review_by?: unknown; review_due?: unknown };
      }
    | undefined;
  const candidates = [
    program.review_by,
    spec?.provenance?.review_by,
    spec?.provenance?.review_due,
    spec?.review_by,
    spec?.review_due,
  ];
  for (const candidate of candidates) {
    if (typeof candidate === "string" && candidate.trim() !== "") {
      return candidate.trim();
    }
  }
  return null;
}

/**
 * Classifies a program's freshness using its ISO review_by date with UTC
 * calendar-day math to avoid timezone off-by-one errors.
 */
export function classifyFreshness(
  reviewBy?: string | null,
  todayIso: string = todayUtcIso(),
): FreshnessBadge {
  if (typeof reviewBy !== "string" || !reviewBy.trim()) {
    return { status: "recheck", label: "Re-check official source" };
  }
  const reviewMs = parseUtcDayMs(reviewBy);
  const todayMs = parseUtcDayMs(todayIso);
  if (reviewMs === null || todayMs === null) {
    return { status: "recheck", label: "Re-check official source" };
  }
  const daysRemaining = Math.floor((reviewMs - todayMs) / 86_400_000);
  if (daysRemaining < 0) {
    return { status: "recheck", label: "Re-check official source" };
  }
  if (daysRemaining <= DUE_SOON_DAYS) {
    return { status: "due_soon", label: "Review due soon" };
  }
  return { status: "fresh", label: "Fresh" };
}
