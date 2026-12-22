import assert from "node:assert/strict";
import test from "node:test";
import { validateAiRulepackSpec } from "../src/lib/wasm-engine.ts";

const rulepack = () => ({
  schema_version: 1,
  id: "gb.official.sample",
  version: "0.1.0",
  status: "draft",
  jurisdiction: "gb",
  authority: "Official Agency",
  effective: { from: "2026-01-01", to: "2099-12-31" },
  inputs: [{ id: "resident", type: "bool" }],
  criteria: [{ id: "check_resident", kind: "require", when: "resident == true" }],
});

const decision = () => ({
  scheme_id: "gb.official.sample",
  outcome: "needs_info",
  missing_inputs: ["resident"],
  criteria: [{ id: "check_resident", result: 2 }],
});

async function withWasm(evaluate, run) {
  const original = globalThis.window;
  globalThis.window = evaluate ? { kenriEvaluate: evaluate } : {};
  try {
    await run();
  } finally {
    if (original === undefined) delete globalThis.window;
    else globalThis.window = original;
  }
}

test("valid AI rulepack is dry-run locally with empty citizen answers", async () => {
  let invocations = 0;
  await withWasm((pack, inputs, asOf) => {
    invocations += 1;
    assert.deepEqual(JSON.parse(pack), rulepack());
    assert.equal(inputs, "{}");
    assert.equal(asOf, "2026-01-01");
    return JSON.stringify(decision());
  }, async () => {
    assert.deepEqual(await validateAiRulepackSpec(rulepack()), { valid: true, warnings: [] });
  });
  assert.equal(invocations, 1);
});

test("rejects missing schema, invalid criterion kind and missing when before WASM", async () => {
  const cases = [
    [null, /rulepack_spec object/],
    [{ ...rulepack(), schema_version: 2 }, /schema_version/],
    [{ ...rulepack(), criteria: [{ id: "bad", kind: "permit", when: "resident == true" }] }, /kind/],
    [{ ...rulepack(), criteria: [{ id: "bad", kind: "require" }] }, /when/],
    [{ ...rulepack(), criteria: [{ id: "bad", kind: "exclude", when: 15 }] }, /when/],
    [{ ...rulepack(), inputs: [{ id: "resident", type: "bool" }, { id: "resident", type: "int" }] }, /duplicate/],
    [{ ...rulepack(), effective: { from: "2026-02-30" } }, /effective/],
  ];
  await withWasm(() => { throw new Error("WASM must not be called"); }, async () => {
    for (const [spec, pattern] of cases) {
      const result = await validateAiRulepackSpec(spec);
      assert.equal(result.valid, false);
      assert.match(result.warnings[0], pattern);
    }
  });
});

test("allows verify criteria without a when expression", async () => {
  const spec = { ...rulepack(), criteria: [{ id: "check_docs", kind: "verify" }] };
  await withWasm(() => JSON.stringify({ ...decision(), outcome: "eligible", missing_inputs: [], criteria: [] }), async () => {
    assert.equal((await validateAiRulepackSpec(spec)).valid, true);
  });
});

test("rejects WASM compilation and evaluation errors", async () => {
  await withWasm(() => JSON.stringify({ error: 'criterion "check_resident": invalid expression' }), async () => {
    const result = await validateAiRulepackSpec(rulepack());
    assert.equal(result.valid, false);
    assert.match(result.warnings[0], /WASM rejected.*invalid expression/);
  });
});

test("rejects invalid WASM response shapes and undeclared input references", async () => {
  for (const response of [
    "{",
    JSON.stringify({ outcome: "not_in_force", criteria: [], missing_inputs: [] }),
    JSON.stringify({ outcome: "needs_info", criteria: [], missing_inputs: ["undeclared"] }),
    JSON.stringify({ outcome: "needs_info", criteria: null, missing_inputs: [] }),
  ]) {
    await withWasm(() => response, async () => {
      const result = await validateAiRulepackSpec(rulepack());
      assert.equal(result.valid, false, response);
    });
  }
});

test("fails closed without Go WASM rather than allowing an unchecked draft", async () => {
  await withWasm(null, async () => {
    const result = await validateAiRulepackSpec(rulepack());
    assert.equal(result.valid, false);
    assert.match(result.warnings[0], /unavailable/);
  });
});
