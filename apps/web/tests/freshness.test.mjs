import assert from "node:assert/strict";
import test from "node:test";
import { DUE_SOON_DAYS, classifyFreshness, resolveReviewDate } from "../src/lib/freshness.ts";

test("classifies fresh, due soon, and expired review_by dates", () => {
  assert.deepEqual(classifyFreshness("2027-02-01", "2026-12-21"), {
    status: "fresh",
    label: "Fresh",
  });
  assert.deepEqual(classifyFreshness("2027-01-20", "2026-12-21"), {
    status: "due_soon",
    label: "Review due soon",
  });
  assert.deepEqual(classifyFreshness("2026-12-21", "2026-12-21"), {
    status: "due_soon",
    label: "Review due soon",
  });
  assert.deepEqual(classifyFreshness("2026-12-20", "2026-12-21"), {
    status: "recheck",
    label: "Re-check official source",
  });
  assert.equal(DUE_SOON_DAYS, 30);
});

test("treats missing and invalid review_by dates as re-check", () => {
  for (const value of [null, undefined, "", "   ", "2026-02-30", "not-a-date"]) {
    assert.deepEqual(classifyFreshness(value, "2026-12-21"), {
      status: "recheck",
      label: "Re-check official source",
    });
  }
});

test("resolveReviewDate checks review_due and skips blank values", () => {
  assert.equal(
    resolveReviewDate({ rulepack_spec: { review_due: "2027-03-06" } }),
    "2027-03-06",
  );
  assert.equal(
    resolveReviewDate({
      review_by: "   ",
      rulepack_spec: {
        provenance: { review_by: "", review_due: "2027-02-01" },
        review_by: "2027-03-06",
      },
    }),
    "2027-02-01",
  );
  assert.equal(
    resolveReviewDate({
      rulepack_spec: { provenance: { review_by: "" }, review_by: "2027-03-06" },
    }),
    "2027-03-06",
  );
  assert.equal(resolveReviewDate({}), null);
});
