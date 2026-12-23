import assert from "node:assert/strict";
import test from "node:test";

import {
  validateConfig,
  collectAnswers,
  evaluateLocal,
  getCurrencyDecimals,
  getReviewDeadline,
  isExpired,
  localDate,
  isValidDate,
  normalizeDateInput,
  parseMoneyToMinorUnits,
} from "../../../packages/sdk-ts/widget/checker-core.mjs";

function fixture() {
  return {
    rulepack_spec: {
      id: "example.scholarship",
      status: "reviewed",
      review_by: "2099-12-31",
      inputs: [
        { id: "age", type: "int" },
        { id: "enrolled", type: "bool" },
      ],
    },

    questions_spec: {
      age: {
        label: "Your age",
        min: 18,
        max: 100,
      },
      enrolled: {
        label: "Are you enrolled?",
      },
    },
  };
}
test("widget accepts a valid configuration", () => {
  const config = fixture();

  assert.equal(
    validateConfig(config),
    config,
  );
});

test("widget rejects missing rulepack configuration", () => {
  assert.throws(
    () => validateConfig({}),
    /Missing rulepack specification/,
  );
});

test("widget rejects missing questions", () => {
  const config = fixture();

  delete config.questions_spec.age;

  assert.throws(
    () => validateConfig(config),
    /Missing question definition/,
  );
});

test("widget rejects unsupported input types", () => {
  const config = fixture();

  config.rulepack_spec.inputs[0].type = "string";

  assert.throws(
    () => validateConfig(config),
    /Unsupported input type/,
  );
});

test("widget rejects duplicate input identifiers", () => {
  const config = fixture();

  config.rulepack_spec.inputs.push({
    id: "age",
    type: "int",
  });

  assert.throws(
    () => validateConfig(config),
    /Duplicate input identifier/,
  );
});

test("widget rejects invalid numeric ranges", () => {
  const config = fixture();

  config.questions_spec.age.min = 100;
  config.questions_spec.age.max = 18;

  assert.throws(
    () => validateConfig(config),
    /Invalid question range/,
  );
});
test("widget converts integer and boolean answers", () => {
  const form = new FormData();

  form.set("age", "21");
  form.set("enrolled", "yes");

  const answers = collectAnswers(
    fixture(),
    form,
  );

  assert.deepEqual(
    { ...answers },
    {
      age: 21,
      enrolled: true,
    },
  );
});

test("widget preserves false boolean answers", () => {
  const form = new FormData();

  form.set("enrolled", "no");

  const answers = collectAnswers(
    fixture(),
    form,
  );

  assert.equal(answers.enrolled, false);
});

test("widget omits unanswered inputs", () => {
  const form = new FormData();

  form.set("age", "");
  form.set("enrolled", "");

  const answers = collectAnswers(
    fixture(),
    form,
  );

  assert.deepEqual(
    Object.keys(answers),
    [],
  );
});

test("widget ignores unrelated form fields", () => {
  const form = new FormData();

  form.set("age", "21");
  form.set("unexpected", "private data");

  const answers = collectAnswers(
    fixture(),
    form,
  );

  assert.deepEqual(
    { ...answers },
    { age: 21 },
  );
});

test("widget rejects fractional integer answers", () => {
  const form = new FormData();

  form.set("age", "21.5");

  assert.throws(
    () => collectAnswers(fixture(), form),
    /valid whole number/,
  );
});

test("widget rejects answers outside permitted bounds", () => {
  const form = new FormData();

  form.set("age", "17");

  assert.throws(
    () => collectAnswers(fixture(), form),
    /below the permitted range/,
  );

  form.set("age", "101");

  assert.throws(
    () => collectAnswers(fixture(), form),
    /above the permitted range/,
  );
});
test("widget formats local dates consistently", () => {
  const date = new Date(2026, 11, 10);

  assert.equal(
    localDate(date),
    "2026-12-10",
  );
});

test("widget recognizes the review deadline", () => {
  const { rulepack_spec } = fixture();

  assert.equal(
    getReviewDeadline(rulepack_spec),
    "2099-12-31",
  );
});

test("widget rejects invalid calendar dates", () => {
  const { rulepack_spec } = fixture();

  rulepack_spec.review_by = "2026-02-31";

  assert.throws(
    () => getReviewDeadline(rulepack_spec),
    /Invalid review deadline/,
  );
});

test("widget blocks expired rulepacks", () => {
  const config = fixture();

  config.rulepack_spec.review_by = "2026-01-01";

  assert.equal(
    isExpired(
      config.rulepack_spec,
      "2026-01-02",
    ),
    true,
  );

  assert.throws(
    () => evaluateLocal(
      config,
      {},
      () => {
        assert.fail(
          "Expired rulepack must not be evaluated",
        );
      },
      "2026-01-02",
    ),
    /due for review/,
  );
});
test("widget passes answers directly to the local evaluator", (t) => {
  const config = fixture();

  const fetchMock = t.mock.method(
    globalThis,
    "fetch",
    () => {
      assert.fail(
        "Evaluation must not make network requests",
      );
    },
  );

  let calls = 0;

  const evaluator = (
    rulepackJson,
    answersJson,
    asOf,
  ) => {
    calls++;

    assert.deepEqual(
      JSON.parse(rulepackJson),
      config.rulepack_spec,
    );

    assert.deepEqual(
      JSON.parse(answersJson),
      {
        age: 21,
        enrolled: true,
      },
    );

    assert.equal(asOf, "2026-12-10");

    return JSON.stringify({
      outcome: "eligible",
      criteria: [],
      missing_inputs: [],
    });
  };

  const decision = evaluateLocal(
    config,
    {
      age: 21,
      enrolled: true,
    },
    evaluator,
    "2026-12-10",
  );

  assert.equal(decision.outcome, "eligible");
  assert.equal(calls, 1);
  assert.equal(fetchMock.mock.callCount(), 0);
});

test("widget rejects invalid evaluation outcomes", () => {
  assert.throws(
    () => evaluateLocal(
      fixture(),
      {},
      () => JSON.stringify({
        outcome: "unexpected",
      }),
    ),
    /Invalid eligibility decision/,
  );
});

test("widget rejects malformed evaluation JSON", () => {
  assert.throws(
    () => evaluateLocal(
      fixture(),
      {},
      () => "invalid json",
    ),
    SyntaxError,
  );
});

test("widget rejects malformed decision criteria", () => {
  assert.throws(
    () => evaluateLocal(
      fixture(),
      {},
      () => JSON.stringify({
        outcome: "eligible",
        criteria: [
          { id: "age", result: 99 },
        ],
      }),
    ),
    /Invalid eligibility criteria/,
  );
});
function moneyFixture() {
  const config = fixture();

  config.rulepack_spec.inputs.push({
    id: "annual_family_income",
    type: "money",
  });

  config.questions_spec.annual_family_income = {
    label: "Annual family income",
    min: 0,
  };

  return config;
}

test("widget accepts money input definitions", () => {
  assert.doesNotThrow(
    () => validateConfig(moneyFixture()),
  );
});

test("widget preserves monetary input values", () => {
  const form = new FormData();

  form.set("annual_family_income", "800000");

  const answers = collectAnswers(
    moneyFixture(),
    form,
  );

  assert.equal(
    answers.annual_family_income,
    800000,
  );
});

test("widget preserves zero monetary values", () => {
  const form = new FormData();

  form.set("annual_family_income", "0");

  const answers = collectAnswers(
    moneyFixture(),
    form,
  );

  assert.equal(
    answers.annual_family_income,
    0,
  );
});

test("widget rejects fractional monetary values", () => {
  const form = new FormData();

  form.set("annual_family_income", "800000.50");

  assert.throws(
    () => collectAnswers(moneyFixture(), form),
    /valid whole number/,
  );
});

test("widget rejects unsafe monetary integers", () => {
  const form = new FormData();

  form.set(
    "annual_family_income",
    "9007199254740993",
  );

  assert.throws(
    () => collectAnswers(moneyFixture(), form),
    /valid whole number/,
  );
});

test("widget omits unanswered monetary inputs", () => {
  const form = new FormData();

  form.set("annual_family_income", "");

  const answers = collectAnswers(
    moneyFixture(),
    form,
  );

  assert.equal(
    Object.hasOwn(answers, "annual_family_income"),
    false,
  );
});
function dateFixture() {
  const config = fixture();

  config.rulepack_spec.inputs.push({
    id: "dob",
    type: "date",
  });

  config.questions_spec.dob = {
    label: "Date of birth",
  };

  return config;
}

test("widget accepts date input definitions", () => {
  assert.doesNotThrow(
    () => validateConfig(dateFixture()),
  );
});

test("widget preserves ISO date answers", () => {
  const form = new FormData();

  form.set("dob", "2007-01-01");

  const answers = collectAnswers(
    dateFixture(),
    form,
  );

  assert.equal(answers.dob, "2007-01-01");
});

test("widget validates leap-year dates", () => {
  assert.equal(isValidDate("2024-02-29"), true);
  assert.equal(isValidDate("2026-02-29"), false);
});

test("widget rejects invalid date answers", () => {
  const form = new FormData();

  form.set("dob", "2026-02-31");

  assert.throws(
    () => collectAnswers(dateFixture(), form),
    /valid date/,
  );
});

test("widget omits unanswered date inputs", () => {
  const form = new FormData();

  form.set("dob", "");

  const answers = collectAnswers(
    dateFixture(),
    form,
  );

  assert.equal(
    Object.hasOwn(answers, "dob"),
    false,
  );
});
test("widget rejects missing review deadlines", () => {
  const config = fixture();

  delete config.rulepack_spec.review_by;

  assert.throws(
    () => validateConfig(config),
    /Missing review deadline/,
  );
});

test("widget accepts a published sibling review deadline", () => {
  const config = fixture();

  delete config.rulepack_spec.review_by;

  config.review_due = "2027-03-06";

  assert.doesNotThrow(
    () => validateConfig(config),
  );

  assert.equal(
    getReviewDeadline(
      config.rulepack_spec,
      config.review_due,
    ),
    "2027-03-06",
  );
});

test("widget rejects invalid explicit review deadlines", () => {
  const config = fixture();

  config.review_due = "2027-02-30";

  assert.throws(
    () => validateConfig(config),
    /Invalid review deadline/,
  );
});

test("widget allows evaluation on the review deadline", () => {
  const config = fixture();

  config.review_due = "2027-03-06";

  assert.equal(
    isExpired(
      config.rulepack_spec,
      "2027-03-06",
      config.review_due,
    ),
    false,
  );
});

test("widget blocks evaluation after the published deadline", () => {
  const config = fixture();

  config.review_due = "2027-03-06";

  assert.throws(
    () =>
      evaluateLocal(
        config,
        {},
        () => {
          assert.fail(
            "Expired rulepack must not be evaluated",
          );
        },
        "2027-03-07",
      ),
    /due for review/,
  );
});

test("widget does not evaluate without a review deadline", () => {
  const config = fixture();

  delete config.rulepack_spec.review_by;

  assert.throws(
    () =>
      evaluateLocal(
        config,
        {},
        () => {
          assert.fail(
            "Rulepack without a deadline must not be evaluated",
          );
        },
        "2026-12-10",
      ),
    /Missing review deadline/,
  );
});

test("currency precision scales 2-decimal, 0-decimal, and 3-decimal amounts without float error", () => {
  assert.equal(getCurrencyDecimals("USD"), 2);
  assert.equal(getCurrencyDecimals("jpy"), 0);
  assert.equal(getCurrencyDecimals("KWD"), 3);
  assert.equal(getCurrencyDecimals(undefined), null);

  assert.equal(parseMoneyToMinorUnits("19.99", "USD"), 1999);
  assert.equal(parseMoneyToMinorUnits("100.5", "GBP"), 10050);
  assert.equal(parseMoneyToMinorUnits("250", "EUR"), 25000);
  assert.equal(parseMoneyToMinorUnits("1500", "JPY"), 1500);
  assert.equal(parseMoneyToMinorUnits("12.345", "KWD"), 12345);
  assert.equal(parseMoneyToMinorUnits("0.00", "USD"), 0);

  assert.throws(() => parseMoneyToMinorUnits("19.999", "USD"), /at most 2 decimal places/);
  assert.throws(() => parseMoneyToMinorUnits("100.5", "JPY"), /valid whole number/);
  assert.throws(() => parseMoneyToMinorUnits("12.3456", "KWD"), /at most 3 decimal places/);
  assert.throws(() => parseMoneyToMinorUnits("1e5", "USD"), /valid whole number/);
  assert.throws(() => parseMoneyToMinorUnits("1,000", "USD"), /valid whole number/);
});

test("collectAnswers scales currency money inputs and trims valid ISO dates", () => {
  const config = {
    rulepack_spec: {
      id: "example.currency-date",
      status: "reviewed",
      review_by: "2099-12-31",
      inputs: [
        { id: "usd_income", type: "money", currency: "USD" },
        { id: "jpy_income", type: "money", currency: "JPY" },
        { id: "kwd_income", type: "money", currency: "KWD" },
        { id: "dob", type: "date" },
      ],
    },
    questions_spec: {
      usd_income: { label: "USD income", min: 0 },
      jpy_income: { label: "JPY income", min: 0 },
      kwd_income: { label: "KWD income", min: 0 },
      dob: { label: "Date of birth" },
    },
  };

  const form = new FormData();
  form.set("usd_income", "19.99");
  form.set("jpy_income", "5000");
  form.set("kwd_income", "3.25");
  form.set("dob", " 2000-02-29 ");

  const answers = collectAnswers(config, form);
  assert.deepEqual(
    { ...answers },
    {
      usd_income: 1999,
      jpy_income: 5000,
      kwd_income: 3250,
      dob: "2000-02-29",
    },
  );
  assert.equal(normalizeDateInput(" 2026-01-01 "), "2026-01-01");
  assert.throws(() => normalizeDateInput("2026-02-30"), /valid date/);
});