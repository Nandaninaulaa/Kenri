import test from 'node:test';
import assert from 'node:assert/strict';
import { generateReceiptKeyPair, signEligibilityReceipt, verifyEligibilityReceipt, exportReceiptPublicKeyJwk, importReceiptPublicKeyJwk, exportReceiptPublicKeySpki, importReceiptPublicKeySpki } from '../../../packages/consent/receipts.mjs';
import { serializeEligibilityReceipt, parseEligibilityReceipt } from '../../../packages/packet/eligibility_receipt.mjs';

const decision = {
  scheme_id: 'sample.scheme', version: '1.0', rulepack_digest: 'a'.repeat(64),
  decision_digest: 'b'.repeat(64), outcome: 'eligible', as_of: '2026-12-19',
  answers: { annual_income: 123456, dob: '2007-01-01' },
  profile: { national_id: 'SENSITIVE-ANSWER' },
  criteria: [{ id: 'private-criterion', result: 1 }],
  missing_inputs: ['income'],
};

test('eligibility receipts export the six approved decision fields and no answers', async () => {
  const keys = await generateReceiptKeyPair();
  const receipt = await signEligibilityReceipt(keys.privateKey, decision);
  const publicKey = await exportReceiptPublicKeyJwk(keys.publicKey);
  const json = serializeEligibilityReceipt(receipt, publicKey);
  const parsed = parseEligibilityReceipt(json);
  assert.deepEqual(Object.keys(parsed.receipt.payload).sort(), [
    'as_of', 'decision_digest', 'outcome', 'rulepack_digest', 'scheme_id', 'version',
  ]);
  for (const secret of ['123456', '2007-01-01', 'SENSITIVE-ANSWER', 'annual_income',
    'national_id', 'private-criterion', 'missing_inputs', 'profile', 'answers']) {
    assert.ok(!json.includes(secret), secret);
  }
  const imported = await importReceiptPublicKeyJwk(parsed.publicKey);
  assert.equal(await verifyEligibilityReceipt(imported, parsed.receipt), true);
});

test('offline verification rejects tampering and public-key mismatch', async () => {
  const keys = await generateReceiptKeyPair();
  const other = await generateReceiptKeyPair();
  const receipt = await signEligibilityReceipt(keys.privateKey, decision);
  const good = parseEligibilityReceipt(serializeEligibilityReceipt(receipt,
    await exportReceiptPublicKeyJwk(keys.publicKey)));
  assert.equal(await verifyEligibilityReceipt(other.publicKey, good.receipt), false);
  assert.equal(await verifyEligibilityReceipt(keys.publicKey, {
    ...good.receipt, payload: { ...good.receipt.payload, outcome: 'ineligible' },
  }), false);
  assert.equal(await verifyEligibilityReceipt(keys.publicKey, {
    ...good.receipt, payload: { ...good.receipt.payload, answers: { dob: 'private' } },
  }), false);
  assert.throws(() => parseEligibilityReceipt(JSON.stringify({
    ...JSON.parse(serializeEligibilityReceipt(receipt, good.publicKey)), answers: 'secret',
  })), /Unexpected receipt fields/);
});

test('JWK and SPKI export/import verify offline without persisting a private key', async () => {
  const keys = await generateReceiptKeyPair();
  assert.equal(keys.privateKey.extractable, false);
  const receipt = await signEligibilityReceipt(keys.privateKey, decision);
  const spki = await exportReceiptPublicKeySpki(keys.publicKey);
  assert.equal(await verifyEligibilityReceipt(await importReceiptPublicKeySpki(spki), receipt), true);
  const jwk = await exportReceiptPublicKeyJwk(keys.publicKey);
  assert.equal(await verifyEligibilityReceipt(await importReceiptPublicKeyJwk(jwk), receipt), true);
});

test('receipt input validation blocks empty fields, invalid dates and non-allowlisted outcomes', async () => {
  const keys = await generateReceiptKeyPair();
  await assert.rejects(() => signEligibilityReceipt(keys.privateKey, { ...decision, as_of: '2026-02-30' }));
  await assert.rejects(() => signEligibilityReceipt(keys.privateKey, { ...decision, outcome: 'approved' }));
  await assert.rejects(() => signEligibilityReceipt(keys.privateKey, { ...decision, rulepack_digest: null }));
});
