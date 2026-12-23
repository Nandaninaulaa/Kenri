import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { programs } from "../src/lib/programs.ts";

test("directory has zero hardcoded programs and dynamic detail route exports", () => {
  assert.equal(programs.length, 0);
  const output = new URL("../out/", import.meta.url);
  assert.ok(existsSync(new URL("programs/detail/index.html", output)));
  const checks = JSON.parse(readFileSync(new URL("checks.json", output)));
  assert.ok(Object.keys(checks).length >= 3);
  for (const [slug, entry] of Object.entries(checks)) {
    assert.ok(entry.rulepack?.id, slug);
    assert.match(entry.review_due, /^\d{4}-\d{2}-\d{2}$/);
  }
});

test("the exported Go WASM evaluates benefit-specific rules", async (t) => {
  const output = new URL("../out/", import.meta.url);
  const readAsset = (name) => readFileSync(new URL(name, output));
  const checks = JSON.parse(readAsset("checks.json"));
  createRequire(import.meta.url)(fileURLToPath(new URL("kenri-wasm-runtime.js", output)));
  const go = new globalThis.Go();
  const { instance } = await WebAssembly.instantiate(readAsset("kenri.wasm"), go.importObject);
  void go.run(instance);

  const evaluate = (slug, inputs) => {
    const { rulepack } = checks[slug];
    return JSON.parse(globalThis.kenriEvaluate(JSON.stringify(rulepack), JSON.stringify(inputs), rulepack.effective.from));
  };
  assert.equal(evaluate("tv-licence", { age: 75, receives_pension_credit: true }).outcome, "eligible");
  assert.equal(evaluate("tv-licence", { age: 74, receives_pension_credit: true }).outcome, "ineligible");
  assert.deepEqual(evaluate("tv-licence", { age: 80, receives_pension_credit: false }).missing_inputs, ["partner_receives_pension_credit"]);

  const savings = { universal_credit: true, pay_threshold: true, lives_in_uk: false };
  assert.deepEqual(evaluate("help-to-save", savings).missing_inputs, ["overseas_exception"]);
  assert.equal(evaluate("help-to-save", { ...savings, overseas_exception: true }).outcome, "eligible");
  assert.equal(evaluate("help-to-save", { ...savings, lives_in_uk: true, pay_threshold: false }).outcome, "ineligible");

  const dental = { other_private_coverage: false, no_own_pension_coverage: false, tax_returns_filed: true, tax_residency: true, income_below_limit: true };
  assert.deepEqual(evaluate("canada-dental", dental).missing_inputs, ["retired_pension_exception"]);
  assert.equal(evaluate("canada-dental", { ...dental, retired_pension_exception: true }).outcome, "eligible");
  assert.equal(evaluate("canada-dental", { ...dental, other_private_coverage: true, retired_pension_exception: true }).outcome, "ineligible");
  assert.equal(evaluate("canada-dental", { ...dental, no_own_pension_coverage: true, income_below_limit: false }).outcome, "ineligible");

  const screened = JSON.parse(globalThis.kenriScreen(
    JSON.stringify([checks["tv-licence"].rulepack, checks["help-to-save"].rulepack, checks["canada-dental"].rulepack]),
    "",
    JSON.stringify({ age: 80, receives_pension_credit: true }),
    checks["tv-licence"].rulepack.effective.from,
  ));
  assert.equal(screened.length, 3);
  const byScheme = Object.fromEntries(screened.map((decision) => [decision.scheme_id, decision]));
  assert.equal(byScheme["uk.tv-licensing.over-75"].outcome, "eligible");
  assert.equal(byScheme["uk.hmrc.help-to-save"].outcome, "needs_info");
  assert.ok(byScheme["uk.hmrc.help-to-save"].missing_inputs.includes("universal_credit"));
  assert.equal(byScheme["ca.federal.dental-care"].outcome, "needs_info");
    await t.test("shared JSON decision conformance", async (t) => {
    const fixtureURL = new URL(
      "../../../spec/conformance/v0-basic.json",
      import.meta.url
    );

    const fixture = JSON.parse(
      readFileSync(fixtureURL, "utf8")
    );

    assert.ok(fixture.rulepack, "Missing shared rulepack");

    assert.ok(
      Array.isArray(fixture.vectors) &&
        fixture.vectors.length > 0,
      "No conformance vectors found"
    );

    for (const vector of fixture.vectors) {
      await t.test(vector.name, () => {
        assert.equal(
          vector.scheme_id,
          fixture.rulepack.id
        );

        assert.equal(
          typeof vector.expected_outcome,
          "string"
        );

        assert.ok(
          Array.isArray(vector.expected_missing_inputs),
          "Missing expected_missing_inputs"
        );

        assert.match(
          vector.expected_rulepack_digest,
          /^[a-f0-9]{64}$/
        );

        assert.match(
          vector.expected_decision_digest,
          /^[a-f0-9]{64}$/
        );

        const decision = JSON.parse(
          globalThis.kenriEvaluate(
            JSON.stringify(fixture.rulepack),
            JSON.stringify(vector.inputs),
            vector.as_of
          )
        );

        assert.ok(
          !Object.hasOwn(decision, "error"),
          `WASM evaluation failed: ${decision.error}`
        );

        assert.equal(
          decision.outcome,
          vector.expected_outcome,
          "Outcome mismatch"
        );

        assert.deepEqual(
          decision.missing_inputs,
          vector.expected_missing_inputs,
          "Missing inputs mismatch"
        );

        assert.equal(
          decision.rulepack_digest,
          vector.expected_rulepack_digest,
          "Rulepack digest mismatch"
        );

        assert.equal(
          decision.decision_digest,
          vector.expected_decision_digest,
          "Decision digest mismatch"
        );
      });
    }
  });
});
