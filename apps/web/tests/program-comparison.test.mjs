import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import {
  buildComparableProgram,
  comparePrograms,
  formatRequirementCell,
} from "../src/lib/program-comparison.ts";

const programA = {
  id: "prog-a",
  title: "Housing Grant",
  region: "US",
  category: "Housing",
  authority: "Department of Housing",
  description: "Support for rent.",
  source: "https://example.gov/housing",
  published_at: "2026-10-01T00:00:00Z",
  questions_spec: {
    resident: { label: "Resident status" },
    income: { label: "Annual income", min: 0, max: 50000 },
  },
  rulepack_spec: {
    id: "housing-grant",
    provenance: { review_by: "2027-03-01" },
    inputs: [
      { id: "resident", type: "bool" },
      { id: "income", type: "money", currency: "USD" },
    ],
  },
};

const programB = {
  id: "prog-b",
  title: "Energy Rebate",
  region: "US",
  category: "Energy",
  authority: "Department of Energy",
  description: "Support for utility bills.",
  source: "https://example.gov/energy",
  published_at: "2026-11-15T00:00:00Z",
  questions_spec: {
    resident: { label: "Resident status" },
    income: { label: "Annual income", min: 0, max: 40000 },
    household_size: { label: "Household size", min: 1 },
  },
  rulepack_spec: {
    id: "energy-rebate",
    inputs: [
      { id: "resident", type: "bool" },
      { id: "income", type: "money", currency: "USD" },
      { id: "household_size", type: "int" },
    ],
  },
};

test("buildComparableProgram handles complete and missing listings gracefully", () => {
  const comparableA = buildComparableProgram("published-prog-a", programA);
  assert.equal(comparableA.available, true);
  assert.equal(comparableA.reviewDate, "2027-03-01");
  assert.equal(comparableA.source, "https://example.gov/housing");
  assert.equal(comparableA.requirements.length, 2);

  const missing = buildComparableProgram("published-missing", undefined);
  assert.equal(missing.available, false);
  assert.equal(missing.title, "Listing unavailable");
  assert.deepEqual(missing.requirements, []);
});

test("comparePrograms identifies matching and differing requirements", () => {
  const result = comparePrograms([
    buildComparableProgram("published-prog-a", programA),
    buildComparableProgram("published-prog-b", programB),
  ]);

  assert.equal(result.programs.length, 2);
  assert.equal(result.requirementRows.length, 3);

  const residentRow = result.requirementRows.find((r) => r.id === "resident");
  assert.equal(residentRow?.status, "matching");

  const incomeRow = result.requirementRows.find((r) => r.id === "income");
  assert.equal(incomeRow?.status, "differs");

  const householdRow = result.requirementRows.find((r) => r.id === "household_size");
  assert.equal(householdRow?.status, "differs");
  assert.equal(householdRow?.values[0].present, false);
  assert.equal(householdRow?.values[1].present, true);
});

test("formatRequirementCell renders readable requirement summaries", () => {
  assert.equal(formatRequirementCell({ present: false }), "Not required");
  assert.equal(
    formatRequirementCell({ present: true, type: "bool" }),
    "Boolean (Yes/No)",
  );
  assert.equal(
    formatRequirementCell({ present: true, type: "money", currency: "USD", min: 0, max: 50000 }),
    "Money (USD) · Range 0–50000",
  );
});

test("workspace-account wires saved program comparison without duplicate storage", () => {
  const account = fs.readFileSync("apps/web/src/app/workspace/workspace-account.tsx", "utf8");
  assert.match(account, /Compare saved programs/);
  assert.match(account, /Clear comparison/);
  assert.doesNotMatch(account, /localStorage|sessionStorage|indexedDB/);
});
