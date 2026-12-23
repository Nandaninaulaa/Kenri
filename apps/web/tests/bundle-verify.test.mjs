import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  canonicalEntriesPayload,
  canonicalSignedPayload,
  isValidBundle,
  verifyBundle,
} from "../src/lib/bundle-verify.ts";

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "../../..");

function sampleRulepackYaml(id, version) {
  return [
    "schema_version: 1",
    `id: ${id}`,
    `version: ${version}`,
    "status: draft",
    "jurisdiction: IN",
    "authority: Example",
    "effective:",
    "  from: 2026-04-01",
    "  to: null",
    "review_due: 2027-04-01",
    "inputs:",
    "  - id: enrolled",
    "    type: bool",
    "    mutable: true",
    "    ask: q.enrolled",
    "criteria:",
    "  - id: enrolled",
    "    kind: require",
    "    when: enrolled",
    "    source: notif",
    "    clause: example",
    "",
  ].join("\n");
}

function makeBundle() {
  const files = {
    "rulepacks/in/example/0.1.0.yaml": "id: in.example\n",
    "rulepacks/uk/example/0.1.0.yaml": "id: uk.example\n",
  };
  const entries = {};
  for (const [path, content] of Object.entries(files)) {
    entries[path] = createHash("sha256").update(content).digest("hex");
  }
  const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const publicKeyPem = publicKey.export({ type: "spki", format: "pem" });
  const bundle = {
    entries,
    rulepacks: [
      { id: "in.example", version: "0.1.0" },
      { id: "uk.example", version: "0.1.0" },
    ],
    kid: "test-kid",
    public_key_pem: publicKeyPem,
    signature_hex: "",
  };
  // Mirror tools/bundle: ECDSA ASN.1 over sha256(canonical signed payload).
  const signature = sign("sha256", Buffer.from(canonicalSignedPayload(bundle)), {
    key: privateKey,
    dsaEncoding: "der",
  });
  bundle.signature_hex = signature.toString("hex");
  return { bundle, files, publicKeyPem };
}

test("valid bundle verifies end to end", async () => {
  const { bundle, files, publicKeyPem } = makeBundle();
  assert.equal(isValidBundle(bundle), true);
  const result = await verifyBundle(bundle, files, publicKeyPem);
  assert.deepEqual(result, { ok: true, errors: [] });
});

test("tampered file content fails its digest", async () => {
  const { bundle, files, publicKeyPem } = makeBundle();
  files["rulepacks/in/example/0.1.0.yaml"] = "id: tampered\n";
  const result = await verifyBundle(bundle, files, publicKeyPem);
  assert.equal(result.ok, false);
  assert.match(result.errors.join("\n"), /digest mismatch/);
});

test("tampered manifest digest fails signature and digest", async () => {
  const { bundle, files, publicKeyPem } = makeBundle();
  bundle.entries["rulepacks/in/example/0.1.0.yaml"] = "0".repeat(64);
  const result = await verifyBundle(bundle, files, publicKeyPem);
  assert.equal(result.ok, false);
  assert.match(result.errors.join("\n"), /signature verification failed/);
});

test("tampered rulepacks fail signature verification", async () => {
  const { bundle, files, publicKeyPem } = makeBundle();
  bundle.rulepacks[0].version = "9.9.9";
  const result = await verifyBundle(bundle, files, publicKeyPem);
  assert.equal(result.ok, false);
  assert.match(result.errors.join("\n"), /signature verification failed/);
});

test("tampered kid fails signature verification", async () => {
  const { bundle, files, publicKeyPem } = makeBundle();
  bundle.kid = "attacker-kid";
  const result = await verifyBundle(bundle, files, publicKeyPem);
  assert.equal(result.ok, false);
  assert.match(result.errors.join("\n"), /signature verification failed/);
});

test("tampered public_key_pem fails signature verification", async () => {
  const { bundle, files, publicKeyPem } = makeBundle();
  bundle.public_key_pem = "-----BEGIN PUBLIC KEY-----\nattacker\n-----END PUBLIC KEY-----\n";
  const result = await verifyBundle(bundle, files, publicKeyPem);
  assert.equal(result.ok, false);
  assert.match(result.errors.join("\n"), /signature verification failed/);
});

test("non-P-256 verification keys are rejected", async () => {
  const { bundle, files } = makeBundle();
  const { publicKey } = generateKeyPairSync("ec", { namedCurve: "P-384" });
  const p384Pem = publicKey.export({ type: "spki", format: "pem" });
  const result = await verifyBundle(bundle, files, p384Pem);
  assert.equal(result.ok, false);
  assert.match(result.errors.join("\n"), /P-256|signature verification error/);
});

test("entries/rulepacks divergence is rejected", async () => {
  const { bundle, files, publicKeyPem } = makeBundle();
  bundle.rulepacks = [{ id: "in.example" }];
  const result = await verifyBundle(bundle, files, publicKeyPem);
  assert.equal(result.ok, false);
  assert.match(result.errors.join("\n"), /diverge/);
});

test("duplicate (id, version) pairs are rejected", async () => {
  const { bundle, files, publicKeyPem } = makeBundle();
  bundle.rulepacks[1] = { id: "in.example", version: "0.1.0" };
  const result = await verifyBundle(bundle, files, publicKeyPem);
  assert.equal(result.ok, false);
  assert.match(result.errors.join("\n"), /duplicate rulepack/);
});

test("same id with distinct versions is accepted", async () => {
  const files = {
    "rulepacks/in/example/0.1.0.yaml": "id: in.example\nversion: 0.1.0\n",
    "rulepacks/in/example/0.2.0.yaml": "id: in.example\nversion: 0.2.0\n",
  };
  const entries = {};
  for (const [path, content] of Object.entries(files)) {
    entries[path] = createHash("sha256").update(content).digest("hex");
  }
  const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const publicKeyPem = publicKey.export({ type: "spki", format: "pem" });
  const bundle = {
    entries,
    rulepacks: [
      { id: "in.example", version: "0.2.0" },
      { id: "in.example", version: "0.1.0" },
    ],
    kid: "test-kid",
    public_key_pem: publicKeyPem,
    signature_hex: "",
  };
  bundle.signature_hex = sign("sha256", Buffer.from(canonicalSignedPayload(bundle)), {
    key: privateKey,
    dsaEncoding: "der",
  }).toString("hex");
  const result = await verifyBundle(bundle, files, publicKeyPem);
  assert.deepEqual(result, { ok: true, errors: [] });
});

test("canonical entries payload still sorts keys and escapes HTML", () => {
  assert.equal(
    canonicalEntriesPayload({ "b.yaml": "2", "a.yaml": "1" }),
    '{"a.yaml":"1","b.yaml":"2"}',
  );
  assert.equal(canonicalEntriesPayload({ "a<b>.yaml": "x>y" }), '{"a\\u003cb\\u003e.yaml":"x\\u003ey"}');
});

test("JS verifier accepts a bundle signed by tools/bundle", async () => {
  // Keep the pack inside tools/ so manifest entry paths stay relative and
  // do not trip the bundler's ".." traversal check.
  const dir = mkdtempSync(join(repoRoot, "tools", "tmp-bundle-"));
  try {
    writeFileSync(join(dir, "pack.yaml"), sampleRulepackYaml("in.example", "0.1.0"));
    const signed = spawnSync("go", ["run", "./bundle", "-ephemeral", dir], {
      cwd: join(repoRoot, "tools"),
      encoding: "utf8",
      env: process.env,
    });
    assert.equal(signed.status, 0, signed.stderr || signed.stdout);
    const bundle = JSON.parse(signed.stdout);
    const files = {
      [Object.keys(bundle.entries)[0]]: readFileSync(join(dir, "pack.yaml")),
    };
    const result = await verifyBundle(bundle, files, bundle.public_key_pem);
    assert.equal(result.ok, true, result.errors.join("\n"));
    assert.equal(canonicalSignedPayload(bundle).includes('"kid":"ephemeral"'), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("missing entry file and malformed bundles are rejected", async () => {
  const { bundle, files, publicKeyPem } = makeBundle();
  delete files["rulepacks/uk/example/0.1.0.yaml"];
  const result = await verifyBundle(bundle, files, publicKeyPem);
  assert.equal(result.ok, false);
  assert.match(result.errors.join("\n"), /missing file/);

  assert.equal(isValidBundle(null), false);
  assert.equal(isValidBundle({ entries: {}, rulepacks: [], signature_hex: "ab" }), false);
  assert.equal(
    isValidBundle({ entries: { a: "not-a-digest" }, rulepacks: [{ id: "x" }], signature_hex: "ab" }),
    false,
  );
  const malformed = await verifyBundle({ nope: true }, {}, publicKeyPem);
  assert.equal(malformed.ok, false);
});
