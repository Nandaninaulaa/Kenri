import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import {
  analyzeWhatIfSensitivity,
  buildCliffEffectCurves,
  extractDateThresholds,
  extractNumericThresholds,
  formatSensitivityValue,
} from "../src/lib/what-if-sensitivity.ts";

const sampleRulepack = {
  id: "test-benefit",
  parameters: { income_limit: 25000, min_age: 18 },
  inputs: [
    { id: "resident", type: "bool" },
    { id: "annual_income", type: "money", currency: "USD" },
    { id: "age", type: "int" },
    { id: "birth_date", type: "date" },
  ],
  criteria: [
    { id: "c_resident", expr: { eq: [{ input: "resident" }, true] } },
    { id: "c_income", expr: { lte: [{ input: "annual_income" }, { param: "income_limit" }] } },
    { id: "c_age", expr: { gte: [{ input: "age" }, { param: "min_age" }] } },
  ],
};

const sampleQuestions = {
  resident: { label: "Are you a resident?" },
  annual_income: { label: "Annual income", min: 0 },
  age: { label: "Your age", min: 0, max: 120 },
  birth_date: { label: "Date of birth" },
};

function makeDeterministicEvaluator() {
  return (_rulepackJson, inputsJson, asOf) => {
    const answers = JSON.parse(inputsJson);
    const missing = [];
    if (typeof answers.resident !== "boolean") missing.push("resident");
    if (typeof answers.annual_income !== "number") missing.push("annual_income");
    if (typeof answers.age !== "number") missing.push("age");

    let outcome = "eligible";
    if (missing.length > 0) {
      outcome = "needs_info";
    } else if (!answers.resident || answers.annual_income > 25000 || answers.age < 18) {
      outcome = "ineligible";
    }

    return JSON.stringify({
      scheme_id: "test-benefit",
      version: "1.0.0",
      status: "active",
      as_of: asOf,
      outcome,
      missing_inputs: missing,
      criteria: [],
      assurance: "local",
      rulepack_digest: "d1",
      decision_digest: "d2",
    });
  };
}

test("extractNumericThresholds reads parameters and respects bounds", () => {
  assert.deepEqual(
    extractNumericThresholds(sampleRulepack, "annual_income", { min: 0 }),
    [24999, 25000, 25001],
  );
  assert.deepEqual(
    extractNumericThresholds(sampleRulepack, "age", { min: 18, max: 120 }),
    [18, 19],
  );
  assert.deepEqual(extractNumericThresholds(sampleRulepack, "nonexistent"), []);
});

test("analyzeWhatIfSensitivity finds numeric and boolean counterfactual flips locally", () => {
  const evaluate = makeDeterministicEvaluator();
  const baselineAnswers = { resident: true, annual_income: 26000, age: 30 };
  const baselineDecision = JSON.parse(
    evaluate(JSON.stringify(sampleRulepack), JSON.stringify(baselineAnswers), "2026-12-19"),
  );

  assert.equal(baselineDecision.outcome, "ineligible");

  const items = analyzeWhatIfSensitivity({
    rulepack: sampleRulepack,
    questions: sampleQuestions,
    answers: baselineAnswers,
    baselineDecision,
    asOf: "2026-12-19",
    evaluate,
  });

  const incomeItem = items.find((item) => item.inputId === "annual_income");
  assert.ok(incomeItem);
  assert.equal(incomeItem.currentValue, 26000);
  assert.equal(incomeItem.suggestedValue, 25000);
  assert.equal(incomeItem.changesOutcome, true);
  assert.equal(incomeItem.counterfactualOutcome, "eligible");
  assert.equal(incomeItem.distance, 1000);

  const residentItem = items.find((item) => item.inputId === "resident");
  assert.ok(residentItem);
  assert.equal(residentItem.currentValue, true);
  assert.equal(residentItem.suggestedValue, false);
  assert.equal(residentItem.changesOutcome, false);

  // A date input that no criterion references stays omitted.
  assert.equal(items.some((item) => item.inputId === "birth_date"), false);
  // Flipping criteria are sorted before non-flipping criteria.
  assert.equal(items[0].changesOutcome, true);
});

test("analyzeWhatIfSensitivity handles missing answers and evaluator errors safely", () => {
  const evaluate = makeDeterministicEvaluator();
  const baselineDecision = {
    scheme_id: "test-benefit",
    version: "1.0.0",
    status: "active",
    as_of: "2026-12-19",
    outcome: "needs_info",
    missing_inputs: ["resident", "annual_income", "age"],
    criteria: [],
    assurance: "local",
    rulepack_digest: "d1",
    decision_digest: "d2",
  };

  const items = analyzeWhatIfSensitivity({
    rulepack: sampleRulepack,
    questions: sampleQuestions,
    answers: {},
    baselineDecision,
    asOf: "2026-12-19",
    evaluate,
  });
  assert.ok(items.length > 0);
  assert.equal(items.every((item) => item.currentValue === undefined), true);

  const throwing = () => {
    throw new Error("WASM failure");
  };
  assert.deepEqual(
    analyzeWhatIfSensitivity({
      rulepack: sampleRulepack,
      questions: sampleQuestions,
      answers: {},
      baselineDecision,
      asOf: "2026-12-19",
      evaluate: throwing,
    }),
    [],
  );
});

test("formatSensitivityValue formats booleans, numbers, money, and dates", () => {
  assert.equal(formatSensitivityValue(undefined, "bool"), "Not answered");
  assert.equal(formatSensitivityValue(true, "bool"), "Yes");
  assert.equal(formatSensitivityValue(false, "bool"), "No");
  assert.equal(formatSensitivityValue(25000, "money", "USD"), "USD 25000");
  assert.equal(formatSensitivityValue(18, "int"), "18");
  assert.equal(formatSensitivityValue("2008-06-01", "date"), "2008-06-01");
});

const dateRulepack = {
  id: "test-date-benefit",
  parameters: [
    {
      id: "window",
      values: [{ from: "2026-01-01", to: "2026-06-30", value: 1 }],
    },
  ],
  inputs: [
    { id: "resident", type: "bool" },
    { id: "birth_date", type: "date" },
  ],
  criteria: [
    { id: "c_resident", when: "resident" },
    { id: "c_birth", when: 'birth_date <= "2009-06-01"' },
  ],
};

function makeDateEvaluator() {
  return (_rulepackJson, inputsJson, asOf) => {
    const answers = JSON.parse(inputsJson);
    const missing = [];
    if (typeof answers.resident !== "boolean") missing.push("resident");
    if (typeof answers.birth_date !== "string") missing.push("birth_date");

    let outcome = "eligible";
    if (missing.length > 0) {
      outcome = "needs_info";
    } else if (!answers.resident || answers.birth_date > "2009-06-01") {
      outcome = "ineligible";
    }

    return JSON.stringify({
      scheme_id: "test-date-benefit",
      version: "1.0.0",
      status: "active",
      as_of: asOf,
      outcome,
      missing_inputs: missing,
      criteria: [],
      assurance: "local",
      rulepack_digest: "d1",
      decision_digest: "d2",
    });
  };
}

test("extractDateThresholds includes boundary dates and nearby calendar days", () => {
  const dates = extractDateThresholds(dateRulepack, "birth_date", "2026-06-01", "2009-06-02");
  assert.ok(dates.includes("2009-06-01"));
  assert.ok(dates.includes("2009-06-02"));
  assert.ok(dates.includes("2009-06-03"));
  assert.ok(dates.includes("2026-06-30"));
  assert.equal(dates.includes("2026-02-31"), false);
});

test("analyzeWhatIfSensitivity suggests a nearby date that restores eligibility", () => {
  const evaluate = makeDateEvaluator();
  const answers = { resident: true, birth_date: "2009-06-02" };
  const baselineDecision = JSON.parse(
    evaluate(JSON.stringify(dateRulepack), JSON.stringify(answers), "2026-06-01"),
  );
  assert.equal(baselineDecision.outcome, "ineligible");

  const items = analyzeWhatIfSensitivity({
    rulepack: dateRulepack,
    questions: { resident: { label: "Resident?" }, birth_date: { label: "Date of birth" } },
    answers,
    baselineDecision,
    asOf: "2026-06-01",
    evaluate,
  });

  const birthItem = items.find((item) => item.inputId === "birth_date");
  assert.ok(birthItem);
  assert.equal(birthItem.type, "date");
  assert.equal(birthItem.currentValue, "2009-06-02");
  assert.equal(birthItem.suggestedValue, "2009-06-01");
  assert.equal(birthItem.changesOutcome, true);
  assert.equal(birthItem.distance, 1);
  assert.ok(birthItem.curve);
  assert.ok(birthItem.curve.cliffs.length > 0);
});

test("buildCliffEffectCurves records numeric and date outcome changes", () => {
  const evaluate = makeDeterministicEvaluator();
  const answers = { resident: true, annual_income: 26000, age: 30 };
  const curves = buildCliffEffectCurves({
    rulepack: sampleRulepack,
    questions: sampleQuestions,
    answers,
    asOf: "2026-12-19",
    evaluate,
  });

  const incomeCurve = curves.find((curve) => curve.inputId === "annual_income");
  assert.ok(incomeCurve);
  assert.deepEqual(
    incomeCurve.points.map((point) => point.value),
    [24999, 25000, 25001, 26000],
  );
  assert.equal(incomeCurve.points.find((point) => point.value === 25000)?.outcome, "eligible");
  assert.equal(incomeCurve.points.find((point) => point.value === 25001)?.outcome, "ineligible");
  assert.ok(incomeCurve.cliffs.some((cliff) => cliff.fromValue === 25000 && cliff.toValue === 25001));

  const dateEvaluate = makeDateEvaluator();
  const dateCurves = buildCliffEffectCurves({
    rulepack: dateRulepack,
    questions: { birth_date: { label: "Date of birth" } },
    answers: { resident: true, birth_date: "2009-06-02" },
    asOf: "2026-06-01",
    evaluate: dateEvaluate,
  });
  const birthCurve = dateCurves.find((curve) => curve.inputId === "birth_date");
  assert.ok(birthCurve);
  assert.equal(birthCurve.type, "date");
  assert.equal(birthCurve.points.find((point) => point.value === "2009-06-01")?.outcome, "eligible");
  assert.equal(birthCurve.points.find((point) => point.value === "2009-06-02")?.outcome, "ineligible");
  assert.ok(birthCurve.cliffs.some((cliff) => cliff.fromValue === "2009-06-01" && cliff.toValue === "2009-06-02"));
});

test("extractNumericThresholds ignores an invalid sunset and keeps the older cap", () => {
  const rulepack = {
    id: "invalid-sunset",
    parameters: [
      {
        id: "income_cap",
        values: [
          { from: "2026-01-01", value: 10000 },
          { from: "2026-02-01", to: "2026-02-31", value: 25000 },
        ],
      },
    ],
    inputs: [{ id: "annual_income", type: "money" }],
    criteria: [{ id: "c_income", when: "annual_income <= income_cap" }],
  };

  assert.deepEqual(
    extractNumericThresholds(rulepack, "annual_income", { min: 0 }, "2026-02-15"),
    [9999, 10000, 10001],
  );
});

test("date helpers preserve years below 100", () => {
  const dates = extractDateThresholds(
    {
      id: "early-year",
      inputs: [{ id: "birth_date", type: "date" }],
      criteria: [{ id: "c_birth", when: 'birth_date <= "0099-12-31"' }],
    },
    "birth_date",
    "0100-01-01",
    "0099-12-31",
  );
  assert.ok(dates.includes("0099-12-31"));
  assert.ok(dates.includes("0100-01-01"));
  assert.equal(dates.includes("1999-12-31"), false);
});

test("extractDateThresholds derives the birthday boundary for age-style rules", () => {
  const dates = extractDateThresholds(
    {
      id: "age-rule",
      inputs: [{ id: "birth_date", type: "date" }],
      criteria: [{ id: "c_age", when: "years_between(birth_date, as_of) >= 18" }],
    },
    "birth_date",
    "2026-06-01",
    "2010-06-01",
  );
  assert.ok(dates.includes("2008-06-01"));
  assert.ok(dates.includes("2008-06-02"));
});

test("analyzeWhatIfSensitivity restores eligibility on the 18th birthday boundary", () => {
  const rulepack = {
    id: "age-rule",
    inputs: [{ id: "birth_date", type: "date" }],
    criteria: [{ id: "c_age", when: "years_between(birth_date, as_of) >= 18" }],
  };
  const evaluate = (_rulepackJson, inputsJson, asOf) => {
    const answers = JSON.parse(inputsJson);
    const outcome = typeof answers.birth_date === "string" && answers.birth_date <= "2008-06-01"
      ? "eligible"
      : "ineligible";
    return JSON.stringify({
      scheme_id: "age-rule",
      version: "1.0.0",
      status: "active",
      as_of: asOf,
      outcome,
      missing_inputs: [],
      criteria: [],
      assurance: "local",
      rulepack_digest: "d1",
      decision_digest: "d2",
    });
  };
  const answers = { birth_date: "2010-06-01" };
  const baselineDecision = JSON.parse(evaluate(JSON.stringify(rulepack), JSON.stringify(answers), "2026-06-01"));
  const items = analyzeWhatIfSensitivity({
    rulepack,
    questions: { birth_date: { label: "Date of birth" } },
    answers,
    baselineDecision,
    asOf: "2026-06-01",
    evaluate,
  });
  const birthItem = items.find((item) => item.inputId === "birth_date");
  assert.ok(birthItem);
  assert.equal(birthItem.suggestedValue, "2008-06-01");
  assert.equal(birthItem.changesOutcome, true);
});

test("extractDateThresholds includes referenced date-valued parameter cutoffs", () => {
  const dates = extractDateThresholds(
    {
      id: "cutoff-rule",
      parameters: [
        {
          id: "cutoff",
          values: [{ from: "2026-01-01", value: "2009-06-01" }],
        },
      ],
      inputs: [{ id: "birth_date", type: "date" }],
      criteria: [{ id: "c_birth", when: "birth_date <= cutoff" }],
    },
    "birth_date",
    "2026-06-01",
    "2010-06-02",
  );
  assert.ok(dates.includes("2009-06-01"));
});

test("extractNumericThresholds reads engine-shaped parameter arrays and when clauses", () => {
  const engineRulepack = {
    id: "engine-shaped",
    parameters: [
      {
        id: "income_cap",
        values: [
          { from: "2026-01-01", to: "2026-06-30", value: 25000 },
          { from: "2026-07-01", value: 30000 },
        ],
      },
    ],
    inputs: [{ id: "annual_income", type: "money" }],
    criteria: [{ id: "c_income", when: "annual_income <= income_cap" }],
  };

  assert.deepEqual(
    extractNumericThresholds(engineRulepack, "annual_income", { min: 0 }, "2026-06-15"),
    [24999, 25000, 25001],
  );
  assert.deepEqual(
    extractNumericThresholds(engineRulepack, "annual_income", { min: 0 }, "2026-07-01"),
    [29999, 30000, 30001],
  );
});

test("what-if helper and checker contain no network or storage exfiltration", () => {
  const helper = fs.readFileSync("apps/web/src/lib/what-if-sensitivity.ts", "utf8");
  assert.doesNotMatch(
    helper,
    /\b(?:fetch|XMLHttpRequest|WebSocket|EventSource|sendBeacon|localStorage|sessionStorage|indexedDB)\b/,
  );

  const checker = fs.readFileSync("apps/web/src/app/programs/detail/eligibility-check.tsx", "utf8");
  assert.match(checker, /What-If sensitivity explorer/);
  assert.match(checker, /Reset to original answers/);
  assert.doesNotMatch(checker, /localStorage|sessionStorage|indexedDB|sendBeacon/);
});
