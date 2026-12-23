import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../../..", import.meta.url));

test("home page renders #browse, #checks, and #updates matching layout nav anchors", () => {
  const pageSrc = readFileSync(join(root, "apps/web/src/app/home-content.tsx"), "utf8");
  assert.match(pageSrc, /id="browse"/);
  assert.match(pageSrc, /id="checks"/);
  assert.match(pageSrc, /id="updates"/);
});

test("byok-ai.ts uses Global default region and AbortController timeout", () => {
  const src = readFileSync(join(root, "apps/web/src/lib/byok-ai.ts"), "utf8");
  assert.match(src, /new AbortController\(\)/);
  assert.match(src, /parsed\.region \?\? "Global"/);
  assert.doesNotMatch(src, /parsed\.region \?\? "United Kingdom"/);
});
