// Portable JSON and QR-ready text for a signed, answer-free eligibility receipt.
// Signing never requires or serializes citizen inputs or personal profiles.
import { canonicalJson, validEligibilityReceiptPayload } from '../consent/receipts.mjs';

const KEY_FIELDS = ['kty', 'crv', 'x', 'y'];

export function serializeEligibilityReceipt(receipt, publicJwk) {
  if (!receipt || typeof receipt !== 'object' || Array.isArray(receipt) ||
      Object.keys(receipt).sort().join(',') !== 'alg,payload,signature' ||
      receipt.alg !== 'ES256' || typeof receipt.signature !== 'string' ||
      !validEligibilityReceiptPayload(receipt.payload)) {
    throw new TypeError('Invalid eligibility receipt');
  }
  if (!publicJwk || publicJwk.kty !== 'EC' || publicJwk.crv !== 'P-256' ||
      typeof publicJwk.x !== 'string' || typeof publicJwk.y !== 'string') {
    throw new TypeError('Expected a public P-256 JWK');
  }
  if ('d' in publicJwk) {
    throw new TypeError('Refusing to serialize a private key where a public key is required');
  }
  const key = Object.fromEntries(KEY_FIELDS.map((field) => [field, publicJwk[field]]));
  return canonicalJson({ alg: 'ES256', payload: receipt.payload, signature: receipt.signature, public_key: key });
}

export function parseEligibilityReceipt(serialized) {
  if (typeof serialized !== 'string' || serialized.length > 8192) {
    throw new TypeError('Receipt JSON is missing or too large');
  }
  const value = JSON.parse(serialized);
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      Object.keys(value).sort().join(',') !== 'alg,payload,public_key,signature') {
    throw new TypeError('Unexpected receipt fields');
  }
  // Canonical serialization also drops any unapproved key metadata.
  const json = serializeEligibilityReceipt(
    { alg: value.alg, payload: value.payload, signature: value.signature }, value.public_key);
  if (Object.keys(value.public_key).sort().join(',') !== 'crv,kty,x,y') {
    throw new TypeError('Unexpected public-key fields');
  }
  const clean = JSON.parse(json);
  return { receipt: { alg: clean.alg, payload: clean.payload, signature: clean.signature }, publicKey: clean.public_key };
}
