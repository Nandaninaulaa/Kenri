// ADR-0006: ECDSA P-256 signed consent receipts via WebCrypto.
import { bytesToBase64, base64ToBytes } from './encoding.mjs';

const subtle = () => globalThis.crypto.subtle;

/**
 * Recursively canonicalize JSON values so nested objects preserve all keys in sorted order.
 */
export function canonicalizeValue(value) {
  if (value === null || typeof value !== 'object') {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => canonicalizeValue(item));
  }
  const sorted = Object.create(null);
  for (const key of Object.keys(value).sort()) {
    const entry = value[key];
    if (entry !== undefined) {
      sorted[key] = canonicalizeValue(entry);
    }
  }
  return sorted;
}

export function canonicalJson(payload) {
  return JSON.stringify(canonicalizeValue(payload));
}

export async function generateReceiptKeyPair() {
  return subtle().generateKey(
    { name: 'ECDSA', namedCurve: 'P-256' },
    false,
    ['sign', 'verify'],
  );
}

export async function signReceipt(privateKey, payload) {
  const canonical = canonicalJson(payload);
  const data = new TextEncoder().encode(canonical);
  const sig = await subtle().sign({ name: 'ECDSA', hash: 'SHA-256' }, privateKey, data);
  return {
    payload,
    alg: 'ES256',
    signature: bytesToBase64(sig),
  };
}

export async function verifyReceipt(publicKey, signedReceipt) {
  if (
    !signedReceipt ||
    typeof signedReceipt !== 'object' ||
    signedReceipt.alg !== 'ES256' ||
    typeof signedReceipt.signature !== 'string'
  ) {
    return false;
  }
  const canonical = canonicalJson(signedReceipt.payload);
  const data = new TextEncoder().encode(canonical);
  let sig;
  try {
    sig = base64ToBytes(signedReceipt.signature);
  } catch {
    // A malformed signature is simply not valid; don't throw at callers
    // that only expect a boolean answer.
    return false;
  }
  return subtle().verify({ name: 'ECDSA', hash: 'SHA-256' }, publicKey, sig, data);
}


// Strict, answer-free eligibility receipts. This is intentionally separate
// from the general consent-receipt API above, which permits arbitrary scopes.
export const ELIGIBILITY_RECEIPT_FIELDS = Object.freeze([
  'scheme_id', 'version', 'rulepack_digest', 'decision_digest', 'outcome', 'as_of',
]);
const ELIGIBILITY_OUTCOMES = new Set(['eligible', 'ineligible', 'needs_info', 'not_in_force']);

export function eligibilityReceiptPayload(decision) {
  if (!decision || typeof decision !== 'object' || Array.isArray(decision)) {
    throw new TypeError('An eligibility decision object is required');
  }
  // Explicit projection: never spread the engine decision or any user answers.
  const payload = Object.fromEntries(ELIGIBILITY_RECEIPT_FIELDS.map((key) => [key, decision[key]]));
  if (!ELIGIBILITY_RECEIPT_FIELDS.slice(0, 4).every((key) =>
    typeof payload[key] === 'string' && payload[key].trim() && payload[key].length <= 512)) {
    throw new TypeError('Invalid eligibility receipt identifiers or digests');
  }
  if (!ELIGIBILITY_OUTCOMES.has(payload.outcome)) {
    throw new TypeError('Invalid eligibility outcome');
  }
  if (typeof payload.as_of !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(payload.as_of) ||
      Number.isNaN(Date.parse(payload.as_of)) ||
      new Date(payload.as_of).toISOString().slice(0, 10) !== payload.as_of) {
    throw new TypeError('Invalid eligibility date');
  }
  return payload;
}

export function validEligibilityReceiptPayload(payload) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return false;
  if (Object.keys(payload).sort().join(',') !== [...ELIGIBILITY_RECEIPT_FIELDS].sort().join(',')) return false;
  try {
    eligibilityReceiptPayload(payload);
    return true;
  } catch {
    return false;
  }
}

export async function signEligibilityReceipt(privateKey, decision) {
  return signReceipt(privateKey, eligibilityReceiptPayload(decision));
}

export async function verifyEligibilityReceipt(publicKey, receipt) {
  if (!receipt || typeof receipt !== 'object' || Array.isArray(receipt) ||
      !validEligibilityReceiptPayload(receipt.payload) ||
      Object.keys(receipt).sort().join(',') !== 'alg,payload,signature') return false;
  try {
    return await verifyReceipt(publicKey, receipt);
  } catch {
    return false;
  }
}

export async function exportReceiptPublicKeyJwk(publicKey) {
  const jwk = await subtle().exportKey('jwk', publicKey);
  return { kty: 'EC', crv: 'P-256', x: jwk.x, y: jwk.y };
}

export async function importReceiptPublicKeyJwk(jwk) {
  if (!jwk || typeof jwk !== 'object' || jwk.kty !== 'EC' || jwk.crv !== 'P-256' ||
      typeof jwk.x !== 'string' || typeof jwk.y !== 'string') {
    throw new TypeError('Expected a P-256 public JWK');
  }
  if ('d' in jwk) {
    throw new TypeError('Refusing to import a private key where a public key is required');
  }
  return subtle().importKey('jwk', { kty: 'EC', crv: 'P-256', x: jwk.x, y: jwk.y },
    { name: 'ECDSA', namedCurve: 'P-256' }, true, ['verify']);
}

export async function exportReceiptPublicKeySpki(publicKey) {
  return bytesToBase64(await subtle().exportKey('spki', publicKey));
}

export async function importReceiptPublicKeySpki(encoded) {
  return subtle().importKey('spki', base64ToBytes(encoded),
    { name: 'ECDSA', namedCurve: 'P-256' }, true, ['verify']);
}
