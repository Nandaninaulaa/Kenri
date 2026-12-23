import assert from "node:assert/strict";
import test from "node:test";
import {
  EMPTY_PROFILE,
  applyLifeEventPreset,
  groupScreenedSchemes,
  isReviewExpired,
  loadScreenablePrograms,
  mapProfileToRulepackInputs,
  mergeScreenablePrograms,
  missingInputsFor,
  programHasLiveChecker,
  programMatchesSelectedRegion,
  profileToSharedAnswers,
  reviewDueFromRulepack,
  screenProgramsLocally,
  toScreenableFromBuiltin,
  toScreenableFromLive,
} from "../src/lib/life-event-screener.ts";

const tvLicence = {
  id: "uk.tv-licensing.over-75",
  jurisdiction: "UK",
  review_due: "2027-03-06",
  inputs: [
    { id: "age", type: "int" },
    { id: "receives_pension_credit", type: "bool" },
    { id: "partner_receives_pension_credit", type: "bool" },
  ],
};

const pell = {
  id: "us.federal.pell-grant",
  jurisdiction: "US",
  review_due: "2027-01-01",
  inputs: [
    { id: "annual_family_income", type: "money", currency: "USD" },
    { id: "enrolled", type: "bool" },
  ],
};

const ukProgram = {
  id: "prog-uk",
  title: "Free TV Licence",
  region: "United Kingdom",
  category: "Older adults",
  authority: "TV Licensing",
  source: "live",
  reviewDue: "2027-03-06",
  questions: {
    age: { label: "How old is the applicant?" },
    receives_pension_credit: { label: "Does the applicant receive Pension Credit?" },
    partner_receives_pension_credit: { label: "Does their partner receive Pension Credit?" },
  },
  rulepack: tvLicence,
};

const usProgram = {
  id: "prog-us",
  title: "Pell Grant",
  region: "United States",
  category: "Education",
  authority: "Federal Student Aid",
  source: "live",
  reviewDue: "2027-01-01",
  questions: {
    annual_family_income: { label: "Annual family income" },
    enrolled: { label: "Currently enrolled" },
  },
  rulepack: pell,
};

function decision(schemeId, outcome, missing = []) {
  return {
    scheme_id: schemeId,
    version: "0.1.0",
    status: "draft",
    as_of: "2026-12-21",
    outcome,
    missing_inputs: missing,
    criteria: [],
    assurance: "self_declared",
    rulepack_digest: "a".repeat(64),
    decision_digest: "b".repeat(64),
  };
}

test("life-event presets fill the shared profile without leaving the tab", () => {
  const turning75 = applyLifeEventPreset(EMPTY_PROFILE, "turning_75");
  assert.equal(turning75.age, "75");
  assert.equal(turning75.senior, "yes");

  const olderAdult = applyLifeEventPreset(EMPTY_PROFILE, "older_adult");
  assert.equal(olderAdult.senior, "yes");
  assert.equal(olderAdult.age, "");

  const student = applyLifeEventPreset(EMPTY_PROFILE, "student");
  assert.equal(student.student, "yes");

  const lowIncome = applyLifeEventPreset(EMPTY_PROFILE, "low_income");
  assert.equal(lowIncome.incomeBand, "under_16k");
});

test("unanswered age stays unknown even when senior is yes", () => {
  assert.deepEqual(
    profileToSharedAnswers({ ...EMPTY_PROFILE, senior: "yes" }),
    {},
  );
  assert.deepEqual(
    mapProfileToRulepackInputs({ ...EMPTY_PROFILE, senior: "yes" }, tvLicence),
    {},
  );
});

test("shared profile maps onto declared rulepack inputs only", () => {
  const profile = {
    ...EMPTY_PROFILE,
    age: "76",
    incomeAmount: "20000",
    student: "yes",
  };

  assert.deepEqual(mapProfileToRulepackInputs(profile, tvLicence), { age: 76 });
  assert.deepEqual(mapProfileToRulepackInputs(profile, pell), {
    annual_family_income: 20000,
    enrolled: true,
  });
  assert.equal(profileToSharedAnswers(profile).age, 76);
});

test("income bands are not submitted as a stand-in exact amount", () => {
  const profile = { ...EMPTY_PROFILE, incomeBand: "45_90k", student: "yes" };
  assert.equal(profileToSharedAnswers(profile).annual_family_income, undefined);
  assert.deepEqual(mapProfileToRulepackInputs(profile, pell), { enrolled: true });
});

test("blank profile answers stay omitted so schemes can return needs_info", () => {
  assert.deepEqual(mapProfileToRulepackInputs(EMPTY_PROFILE, tvLicence), {});
  assert.deepEqual(profileToSharedAnswers(EMPTY_PROFILE), {});
});

test("invalid ages are rejected instead of being guessed", () => {
  assert.throws(
    () => profileToSharedAnswers({ ...EMPTY_PROFILE, age: "12.5" }),
    /whole age/,
  );
});

test("region matching accepts catalog names and rulepack jurisdictions", () => {
  assert.equal(programMatchesSelectedRegion(ukProgram, "United Kingdom"), true);
  assert.equal(programMatchesSelectedRegion(ukProgram, "UK"), true);
  assert.equal(programMatchesSelectedRegion(ukProgram, "Canada"), false);
  assert.equal(programMatchesSelectedRegion(usProgram, ""), true);
});

test("live listings take precedence over built-in checks with the same scheme id", () => {
  const live = toScreenableFromLive({
    id: "11111111-1111-4111-8111-111111111111",
    title: "Live TV Licence",
    region: "United Kingdom",
    category: "Older adults",
    authority: "TV Licensing",
    description: "Live listing",
    source: "https://www.tvlicensing.co.uk/",
    published_at: "2026-12-06T00:00:00Z",
    questions_spec: ukProgram.questions,
    rulepack_spec: tvLicence,
  });
  const builtin = toScreenableFromBuiltin("tv-licence", {
    rulepack: tvLicence,
    review_due: "2027-03-06",
  });
  assert.ok(live);
  assert.ok(builtin);
  assert.equal(builtin.title, "Tv Licence");
  assert.equal(builtin.questions.age.label, "Age");
  assert.equal(builtin.source, "builtin");
  assert.equal(builtin.reviewDue, "2027-03-06");
  assert.equal(programHasLiveChecker(live), true);
  assert.equal(programHasLiveChecker(builtin), false);
  const merged = mergeScreenablePrograms([live], [builtin]);
  assert.equal(merged.length, 1);
  assert.equal(merged[0].title, "Live TV Licence");
});

test("successful live directory responses stay authoritative even when empty", async () => {
  const programs = await loadScreenablePrograms({
    workspaceConfigured: true,
    loadLive: async () => [],
    loadChecks: async () => ({
      "tv-licence": { rulepack: tvLicence, review_due: "2027-03-06" },
    }),
  });
  assert.deepEqual(programs, []);
});

test("unset workspace key falls back to built-in checks", async () => {
  const programs = await loadScreenablePrograms({
    workspaceConfigured: false,
    loadLive: async () => {
      throw new Error("live directory should not be used");
    },
    loadChecks: async () => ({
      "tv-licence": { rulepack: tvLicence, review_due: "2027-03-06" },
    }),
  });
  assert.equal(programs.length, 1);
  assert.equal(programs[0].source, "builtin");
});

test("failed live and builtin loads propagate instead of looking empty", async () => {
  await assert.rejects(
    () =>
      loadScreenablePrograms({
        workspaceConfigured: true,
        loadLive: async () => {
          throw new Error("live unavailable");
        },
        loadChecks: async () => {
          throw new Error("checks unavailable");
        },
      }),
    /live unavailable/,
  );
});

test("failed live directory falls back to built-in checks", async () => {
  const programs = await loadScreenablePrograms({
    workspaceConfigured: true,
    loadLive: async () => {
      throw new Error("live unavailable");
    },
    loadChecks: async () => ({
      "help-to-save": { rulepack: { id: "uk.hmrc.help-to-save", jurisdiction: "UK", inputs: [] }, review_due: "2027-03-06" },
    }),
  });
  assert.equal(programs.length, 1);
  assert.equal(programs[0].id, "help-to-save");
});

test("screening groups local WASM decisions and surfaces missing inputs per scheme", () => {
  const calls = [];
  const result = screenProgramsLocally(
    [ukProgram, usProgram],
    { ...EMPTY_PROFILE, region: "United Kingdom", age: "80" },
    "2026-12-21",
    (rulepacks, jurisdiction, answers, asOf) => {
      calls.push({ rulepacks, jurisdiction, answers, asOf });
      return [decision("uk.tv-licensing.over-75", "needs_info", ["receives_pension_credit"])];
    },
  );

  assert.equal(calls.length, 1);
  assert.equal(calls[0].jurisdiction, "");
  assert.equal(calls[0].rulepacks.length, 1);
  assert.equal(calls[0].answers.age, 80);
  assert.equal(result.groups.needs_info.length, 1);
  assert.equal(result.groups.eligible.length, 0);
  assert.deepEqual(result.groups.needs_info[0].missing, [
    { id: "receives_pension_credit", label: "Does the applicant receive Pension Credit?" },
  ]);
});

test("income band endpoints that disagree stay needs_info on both evaluation paths", () => {
  const profile = { ...EMPTY_PROFILE, incomeBand: "45_90k", student: "yes" };
  const evaluate = (_rulepack, answers) =>
    decision(
      "us.federal.pell-grant",
      answers.annual_family_income > 60000 ? "ineligible" : "eligible",
    );

  const viaEvaluate = screenProgramsLocally([usProgram], profile, "2026-12-21", () => null, evaluate);
  assert.equal(viaEvaluate.groups.needs_info.length, 1);
  assert.equal(viaEvaluate.groups.eligible.length, 0);
  assert.deepEqual(viaEvaluate.groups.needs_info[0].missing.map((item) => item.id), [
    "annual_family_income",
  ]);

  const viaScreen = screenProgramsLocally(
    [usProgram],
    profile,
    "2026-12-21",
    (_rulepacks, _jurisdiction, answers) => [
      decision(
        "us.federal.pell-grant",
        answers.annual_family_income > 60000 ? "ineligible" : "eligible",
      ),
    ],
    evaluate,
  );
  assert.equal(viaScreen.groups.needs_info.length, 1);
  assert.equal(viaScreen.groups.eligible.length, 0);
});

test("income band endpoints that agree can return a definite outcome", () => {
  const result = screenProgramsLocally(
    [usProgram],
    { ...EMPTY_PROFILE, incomeBand: "under_16k", student: "yes" },
    "2026-12-21",
    () => null,
    (_rulepack, answers) =>
      decision(
        "us.federal.pell-grant",
        answers.enrolled === true && answers.annual_family_income <= 60000
          ? "eligible"
          : "ineligible",
      ),
  );
  assert.equal(result.groups.eligible.length, 1);
});

test("screening falls back to per-scheme evaluation when the batch API is unavailable", () => {
  const result = screenProgramsLocally(
    [usProgram],
    { ...EMPTY_PROFILE, incomeAmount: "12000", student: "yes" },
    "2026-12-21",
    () => null,
    (_rulepack, answers) =>
      decision(
        "us.federal.pell-grant",
        answers.enrolled === true && answers.annual_family_income === 12000
          ? "eligible"
          : "needs_info",
      ),
  );

  assert.equal(result.groups.eligible.length, 1);
  assert.equal(result.groups.eligible[0].program.title, "Pell Grant");
});

test("failed program evaluations are reported instead of dropped", () => {
  const result = screenProgramsLocally(
    [ukProgram, usProgram],
    { ...EMPTY_PROFILE, age: "80", incomeAmount: "12000", student: "yes" },
    "2026-12-21",
    () => [decision("uk.tv-licensing.over-75", "needs_info", ["receives_pension_credit"])],
    (rulepack) => (rulepack.id === "us.federal.pell-grant" ? null : decision("uk.tv-licensing.over-75", "needs_info")),
  );

  assert.equal(result.groups.needs_info.length, 1);
  assert.equal(result.errors.length, 1);
  assert.equal(result.errors[0].program.title, "Pell Grant");
});

test("stale rulepacks past review_due do not receive an ordinary eligibility decision", () => {
  const staleProgram = { ...ukProgram, reviewDue: "2026-01-01" };
  const result = screenProgramsLocally(
    [staleProgram],
    { ...EMPTY_PROFILE, age: "80" },
    "2026-12-21",
    () => [decision("uk.tv-licensing.over-75", "eligible")],
  );
  assert.equal(result.stale.length, 1);
  assert.equal(result.groups.eligible.length, 0);
  assert.equal(isReviewExpired("2026-01-01", "2026-12-21"), true);
  assert.equal(reviewDueFromRulepack({ provenance: { review_by: "2027-04-01" } }), "2027-04-01");
});

test("missing input labels fall back to a readable field name", () => {
  const missing = missingInputsFor(
    { ...ukProgram, questions: {} },
    decision("uk.tv-licensing.over-75", "needs_info", ["partner_receives_pension_credit"]),
  );
  assert.deepEqual(missing, [
    { id: "partner_receives_pension_credit", label: "Partner receives pension credit" },
  ]);
});

test("screening submit path performs no network I/O", () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = () => {
    throw new Error("screening must not use the network");
  };
  try {
    const result = screenProgramsLocally(
      [ukProgram],
      { ...EMPTY_PROFILE, age: "80" },
      "2026-12-21",
      () => [decision("uk.tv-licensing.over-75", "needs_info", ["receives_pension_credit", "partner_receives_pension_credit"])],
    );
    assert.equal(result.groups.needs_info.length, 1);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("grouped results keep eligible, needs_info and ineligible separate", () => {
  const grouped = groupScreenedSchemes([
    {
      program: ukProgram,
      decision: { outcome: "eligible", missing_inputs: [], scheme_id: "a" },
      missing: [],
    },
    {
      program: usProgram,
      decision: { outcome: "ineligible", missing_inputs: [], scheme_id: "b" },
      missing: [],
    },
  ]);
  assert.equal(grouped.eligible.length, 1);
  assert.equal(grouped.ineligible.length, 1);
  assert.equal(grouped.needs_info.length, 0);
});
