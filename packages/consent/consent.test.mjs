import test from 'node:test';
import assert from 'node:assert/strict';
import {
  encryptVault,
  decryptVault,
  deriveVaultKeyFromPRF,
  encryptVaultWithPRF,
  decryptVaultWithPRF,
  encryptVaultDualSlot,
  decryptVaultDualSlotWithPassphrase,
  decryptVaultDualSlotWithPRF,
  VAULT_VERSION_AAD,
  VAULT_VERSION_DUAL,
  MIN_PBKDF2_ITERATIONS,
} from './vault.mjs';
import { generateReceiptKeyPair, signReceipt, verifyReceipt, importReceiptPublicKeyJwk } from './receipts.mjs';
import { looksLikeNationalId } from './guard.mjs';
import { MockClaimProvider, computeDecisionAssurance } from './claims.mjs';
import {
  generateECDHKeyPair,
  encryptForRecipient,
  decryptFromSender,
  exportECDHPublicKeyJwk,
  importECDHPublicKeyJwk,
  SHARING_ALG,
} from './sharing.mjs';

test('vault AES-256-GCM encrypt/decrypt roundtrip and wrong-passphrase rejection', async () => {
  const profile = { dob: '2007-01-01', annual_family_income: 500000 };
  const env = await encryptVault('correct-horse-battery-staple', profile, 600_000);
  assert.equal(env.kdf, 'PBKDF2-HMAC-SHA256');
  const decoded = await decryptVault('correct-horse-battery-staple', env);
  assert.deepEqual(decoded, profile);
  await assert.rejects(() => decryptVault('wrong-passphrase', env));
});

test('ECDSA P-256 consent receipt sign and verify', async () => {
  const kp = await generateReceiptKeyPair();
  const receipt = await signReceipt(kp.privateKey, {
    purpose: 'eligibility-check',
    scope: ['dob', 'annual_family_income'],
    recipient: 'local-wasm',
    issued_at: '2026-12-02T00:00:00Z',
  });
  assert.equal(await verifyReceipt(kp.publicKey, receipt), true);
  const tampered = { ...receipt, payload: { ...receipt.payload, recipient: 'other' } };
  assert.equal(await verifyReceipt(kp.publicKey, tampered), false);
});

test('national identifier guard blocks SSN and Verhoeff-valid Aadhaar', () => {
  assert.equal(looksLikeNationalId('123-45-6789'), 'US_SSN');
  assert.equal(looksLikeNationalId('234123412346'), 'IN_AADHAAR');
  assert.equal(looksLikeNationalId('500000'), null);
});

test('MockClaimProvider verifies receipt and computeDecisionAssurance uses weakest provenance', async () => {
  const kp = await generateReceiptKeyPair();
  const receipt = await signReceipt(kp.privateKey, {
    purpose: 'income-verification',
    scope: ['annual_family_income'],
    recipient: 'mock',
    issued_at: '2026-12-02T00:00:00Z',
  });
  const provider = new MockClaimProvider();
  const claims = await provider.request(['annual_family_income'], receipt, kp.publicKey, { annual_family_income: 500000 });
  assert.equal(claims[0].provenance, 'issuer_verified');
  assert.equal(computeDecisionAssurance(['issuer_verified', 'issuer_verified']), 'verified');
  assert.equal(computeDecisionAssurance(['issuer_verified', 'self_declared']), 'self_declared');
});

test('ephemeral-static ECDH P-256 + AAD recipient-bound receipt sharing', async () => {
  const recipient = await generateECDHKeyPair();
  const otherRecipient = await generateECDHKeyPair();
  const receipt = { purpose: 'share', scope: ['dob'], recipient: 'ngo-1' };

  const env1 = await encryptForRecipient(recipient.publicKey, receipt);
  const env2 = await encryptForRecipient(recipient.publicKey, receipt);

  assert.equal(env1.alg, SHARING_ALG);
  assert.ok(env1.ephemeral_public_key);
  assert.equal('d' in env1.ephemeral_public_key, false);

  // Forward secrecy: fresh ephemeral keypair and ciphertext per encryption.
  assert.notDeepEqual(env1.ephemeral_public_key, env2.ephemeral_public_key);
  assert.notEqual(env1.ciphertext, env2.ciphertext);
  assert.notEqual(env1.salt, env2.salt);
  assert.notEqual(env1.iv, env2.iv);

  assert.deepEqual(await decryptFromSender(recipient.privateKey, recipient.publicKey, env1), receipt);
  assert.deepEqual(await decryptFromSender(recipient.privateKey, recipient.publicKey, env2), receipt);

  // Unsupported algorithm.
  await assert.rejects(
    () => decryptFromSender(recipient.privateKey, recipient.publicKey, { ...env1, alg: 'AES-128-CBC' }),
    /Unsupported sharing envelope algorithm/,
  );

  // AAD / recipient binding tampering.
  await assert.rejects(
    () => decryptFromSender(otherRecipient.privateKey, otherRecipient.publicKey, env1),
  );
  await assert.rejects(
    () => decryptFromSender(recipient.privateKey, otherRecipient.publicKey, env1),
  );

  // Tampered salt, IV, ciphertext.
  const badSalt = btoa(String.fromCharCode(...new Uint8Array(16).fill(1)));
  await assert.rejects(
    () => decryptFromSender(recipient.privateKey, recipient.publicKey, { ...env1, salt: badSalt }),
  );
  const badIv = btoa(String.fromCharCode(...new Uint8Array(12).fill(2)));
  await assert.rejects(
    () => decryptFromSender(recipient.privateKey, recipient.publicKey, { ...env1, iv: badIv }),
  );
  await assert.rejects(
    () => decryptFromSender(recipient.privateKey, recipient.publicKey, { ...env1, ciphertext: btoa('corrupted') }),
  );

  // Malformed binary field lengths and invalid base64.
  await assert.rejects(
    () => decryptFromSender(recipient.privateKey, recipient.publicKey, { ...env1, salt: btoa('short') }),
    /Invalid salt length/,
  );
  await assert.rejects(
    () => decryptFromSender(recipient.privateKey, recipient.publicKey, { ...env1, salt: btoa('x'.repeat(17)) }),
    /Invalid salt length/,
  );
  await assert.rejects(
    () => decryptFromSender(recipient.privateKey, recipient.publicKey, { ...env1, iv: btoa('short') }),
    /Invalid iv length/,
  );
  await assert.rejects(
    () => decryptFromSender(recipient.privateKey, recipient.publicKey, { ...env1, iv: btoa('x'.repeat(13)) }),
    /Invalid iv length/,
  );
  await assert.rejects(
    () => decryptFromSender(recipient.privateKey, recipient.publicKey, { ...env1, salt: '!!!bad!!!' }),
    /Invalid base64/,
  );
  await assert.rejects(
    () => decryptFromSender(recipient.privateKey, recipient.publicKey, { ...env1, salt: undefined }),
    /Missing or invalid salt/,
  );
  await assert.rejects(
    () => decryptFromSender(recipient.privateKey, recipient.publicKey, { ...env1, iv: undefined }),
    /Missing or invalid iv/,
  );

  // Invalid ephemeral public key / wrong curve / private key rejected.
  await assert.rejects(
    () => decryptFromSender(recipient.privateKey, recipient.publicKey, { ...env1, ephemeral_public_key: { kty: 'EC', crv: 'P-384', x: 'a', y: 'b' } }),
    /Unsupported ECDH key type or curve/,
  );
  await assert.rejects(
    () => importECDHPublicKeyJwk({ kty: 'EC', crv: 'P-256', x: 'a', y: 'b', d: 'secret' }),
    /Refusing to import a private key/,
  );
  const exported = await exportECDHPublicKeyJwk(recipient.publicKey);
  const reimported = await importECDHPublicKeyJwk(exported);
  assert.equal(reimported.algorithm.namedCurve, 'P-256');
});

test('nested receipt payloads preserve canonical keys and detect nested tampering', async () => {
  const kp = await generateReceiptKeyPair();
  const payload = {
    purpose: 'eligibility-check',
    recipient: 'local-wasm',
    evidence: {
      scheme: 'pm-scholarship',
      nested: { zKey: 10, aKey: 'valid' },
      tags: ['income', 'residency'],
    },
    issued_at: '2026-12-09T00:00:00Z',
  };
  const receipt = await signReceipt(kp.privateKey, payload);
  assert.equal(await verifyReceipt(kp.publicKey, receipt), true);

  // Reordered nested object keys must still verify
  const reordered = {
    ...receipt,
    payload: {
      ...payload,
      evidence: {
        tags: ['income', 'residency'],
        nested: { aKey: 'valid', zKey: 10 },
        scheme: 'pm-scholarship',
      },
    },
  };
  assert.equal(await verifyReceipt(kp.publicKey, reordered), true);

  // Tampering a nested field must fail verification
  const tampered = {
    ...receipt,
    payload: {
      ...payload,
      evidence: {
        ...payload.evidence,
        nested: { zKey: 99, aKey: 'valid' },
      },
    },
  };
  assert.equal(await verifyReceipt(kp.publicKey, tampered), false);
});

test('vault, receipts, and sharing execute without global Buffer', async () => {
  const originalBuffer = globalThis.Buffer;
  globalThis.Buffer = undefined;
  try {
    const profile = { dob: '2007-01-01', meta: { verified: true } };
    const vaultEnv = await encryptVault('buffer-free-passphrase', profile, 600_000);
    assert.deepEqual(await decryptVault('buffer-free-passphrase', vaultEnv), profile);

    const kp = await generateReceiptKeyPair();
    const signed = await signReceipt(kp.privateKey, { purpose: 'browser-test', nested: { ok: true } });
    assert.equal(await verifyReceipt(kp.publicKey, signed), true);

    const recipient = await generateECDHKeyPair();
    const sharedEnv = await encryptForRecipient(recipient.publicKey, signed);
    assert.deepEqual(await decryptFromSender(recipient.privateKey, recipient.publicKey, sharedEnv), signed);
  } finally {
    globalThis.Buffer = originalBuffer;
  }
});

test('receipts preserve own __proto__ properties in canonical signature', async () => {
  const kp = await generateReceiptKeyPair();
  const payload = JSON.parse('{"__proto__":{"purpose":"allowed"},"purpose":"x"}');
  const receipt = await signReceipt(kp.privateKey, payload);
  assert.equal(await verifyReceipt(kp.publicKey, receipt), true);

  const tampered = {
    ...receipt,
    payload: JSON.parse('{"__proto__":{"purpose":"tampered"},"purpose":"x"}'),
  };
  assert.equal(await verifyReceipt(kp.publicKey, tampered), false);
});

test('verifyReceipt returns false on a malformed base64 signature instead of throwing', async () => {
  const kp = await generateReceiptKeyPair();
  const receipt = await signReceipt(kp.privateKey, { scope: ['dob'], issued_at: '2026-12-02T00:00:00Z' });
  assert.equal(await verifyReceipt(kp.publicKey, { ...receipt, signature: '!!!not-base64!!!' }), false);
});

test('MockClaimProvider rejects expired receipts and out-of-scope fields', async () => {
  const kp = await generateReceiptKeyPair();
  const provider = new MockClaimProvider();
  const expired = await signReceipt(kp.privateKey, {
    scope: ['annual_family_income'],
    issued_at: '2020-01-01T00:00:00Z',
    expires_at: '2020-06-01T00:00:00Z',
  });
  await assert.rejects(
    () => provider.request(['annual_family_income'], expired, kp.publicKey, {}),
    /expired/,
  );
  const receipt = await signReceipt(kp.privateKey, {
    scope: ['annual_family_income'],
    issued_at: '2026-12-02T00:00:00Z',
    expires_at: '2999-01-01T00:00:00Z',
  });
  await assert.rejects(
    () => provider.request(['bank_account'], receipt, kp.publicKey, {}),
    /outside consent scope/,
  );
});

test('MockClaimProvider fails closed on a missing or non-array scope and a malformed expires_at', async () => {
  const kp = await generateReceiptKeyPair();
  const provider = new MockClaimProvider();
  const request = async (payload) =>
    provider.request(['annual_family_income'], await signReceipt(kp.privateKey, payload), kp.publicKey, {});

  await assert.rejects(() => request({ issued_at: '2026-12-02T00:00:00Z' }), /scope must be an array/);
  await assert.rejects(
    () => request({ scope: 'annual_family_income', issued_at: '2026-12-02T00:00:00Z' }),
    /scope must be an array/,
  );
  await assert.rejects(
    () => request({ scope: ['annual_family_income'], issued_at: '2026-12-02T00:00:00Z', expires_at: 'not-a-date' }),
    /invalid expires_at/,
  );
  await assert.rejects(
    () => request({ scope: ['annual_family_income'], issued_at: '2026-12-02T00:00:00Z', expires_at: 4102444800000 }),
    /invalid expires_at/,
  );
  // A well-formed receipt without expires_at is still accepted.
  const claims = await request({ scope: ['annual_family_income'], issued_at: '2026-12-02T00:00:00Z' });
  assert.equal(claims.length, 1);
});

test('national identifier guard ignores 9-digit numbers SSA never issues', () => {
  for (const s of ['000123456', '666123456', '900123456', '123006789', '123450000']) {
    assert.equal(looksLikeNationalId(s), null, s);
  }
  assert.equal(looksLikeNationalId('123456789'), 'US_SSN');
});

test('vault v2 binds AAD metadata and rejects tampering', async () => {
  const profile = { dob: '2007-01-01', income: 12345 };
  const env = await encryptVault('strong-passphrase', profile, MIN_PBKDF2_ITERATIONS);
  assert.equal(env.version, VAULT_VERSION_AAD);
  assert.deepEqual(await decryptVault('strong-passphrase', env), profile);

  await assert.rejects(() => decryptVault('strong-passphrase', { ...env, version: 99 }), /Unsupported vault envelope version/);
  await assert.rejects(() => decryptVault('strong-passphrase', { ...env, kdf: 'OTHER-KDF' }), /Unsupported vault KDF/);
  await assert.rejects(() => decryptVault('strong-passphrase', { ...env, iterations: MIN_PBKDF2_ITERATIONS + 1 }));
  const otherSalt = btoa(String.fromCharCode(...new Uint8Array(16).fill(9)));
  await assert.rejects(() => decryptVault('strong-passphrase', { ...env, salt: otherSalt }));
});

test('WebAuthn PRF helpers validate 32-byte output and roundtrip cleanly', async () => {
  const prf = new Uint8Array(32).fill(7);
  const wrongPrf = new Uint8Array(32).fill(8);
  const salt = new Uint8Array(16).fill(3);

  await assert.rejects(() => deriveVaultKeyFromPRF(new Uint8Array(16), salt), /expected 32 bytes/);
  await assert.rejects(() => deriveVaultKeyFromPRF(null, salt), /Missing or invalid/);
  await assert.rejects(() => deriveVaultKeyFromPRF(prf, new Uint8Array(8)), /expected 16 bytes/);

  const profile = { enrolled: true };
  const env = await encryptVaultWithPRF(prf, profile);
  assert.equal(env.version, VAULT_VERSION_AAD);
  assert.equal(env.kdf, 'HKDF-SHA256-PRF');
  assert.deepEqual(await decryptVaultWithPRF(prf, env), profile);
  await assert.rejects(() => decryptVaultWithPRF(wrongPrf, env));
});

test('dual-slot vault protects one DEK with independent passphrase and PRF slots', async () => {
  const prf = new Uint8Array(32).fill(5);
  const profile = { dob: '2006-05-04', enrolled: true };
  const env = await encryptVaultDualSlot(profile, {
    passphrase: 'correct-horse-battery-staple',
    prfOutputBytes: prf,
  });
  assert.equal(env.version, VAULT_VERSION_DUAL);
  assert.deepEqual(await decryptVaultDualSlotWithPassphrase('correct-horse-battery-staple', env), profile);
  assert.deepEqual(await decryptVaultDualSlotWithPRF(prf, env), profile);

  // Corrupting the PRF slot must not break passphrase unlock.
  const corruptPrf = { ...env, slots: { ...env.slots, prf: { ...env.slots.prf, wrapped_dek: btoa('bad') } } };
  assert.deepEqual(await decryptVaultDualSlotWithPassphrase('correct-horse-battery-staple', corruptPrf), profile);
  await assert.rejects(() => decryptVaultDualSlotWithPRF(prf, corruptPrf));

  // Corrupting the passphrase slot must not break PRF unlock.
  const corruptPass = { ...env, slots: { ...env.slots, passphrase: { ...env.slots.passphrase, wrapped_dek: btoa('bad') } } };
  assert.deepEqual(await decryptVaultDualSlotWithPRF(prf, corruptPass), profile);
  await assert.rejects(() => decryptVaultDualSlotWithPassphrase('correct-horse-battery-staple', corruptPass));
});

test('importReceiptPublicKeyJwk rejects a private JWK', async () => {
  const keys = await generateReceiptKeyPair();
  const publicJwk = await globalThis.crypto.subtle.exportKey('jwk', keys.publicKey);
  // Same coordinates plus a private scalar: a private JWK passed by mistake.
  await assert.rejects(importReceiptPublicKeyJwk({ ...publicJwk, d: 'c2VjcmV0' }), TypeError);
  assert.ok(await importReceiptPublicKeyJwk(publicJwk));
});
