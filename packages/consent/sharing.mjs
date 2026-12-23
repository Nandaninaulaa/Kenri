// ADR-0006: Ephemeral-static ECDH P-256 + HKDF-SHA256 + AES-256-GCM with AAD (#69, #263).
import { bytesToBase64, base64ToBytes } from './encoding.mjs';

const subtle = () => globalThis.crypto.subtle;
export const SHARING_ALG = 'ECDH-P256-EPHEMERAL+HKDF-SHA256+AES-256-GCM';
const SHARING_INFO = new TextEncoder().encode('kenri-receipt-sharing-v2');
const SALT_BYTES = 16;
const IV_BYTES = 12;

function encodeLengthPrefixed(bytes) {
  const out = new Uint8Array(4 + bytes.byteLength);
  const view = new DataView(out.buffer);
  view.setUint32(0, bytes.byteLength, false);
  out.set(bytes, 4);
  return out;
}

function concatBytes(parts) {
  const total = parts.reduce((sum, part) => sum + part.byteLength, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.byteLength;
  }
  return out;
}

function buildSharingAAD(alg, saltBytes, recipientFingerprint) {
  const enc = new TextEncoder();
  return concatBytes([
    encodeLengthPrefixed(enc.encode(alg)),
    encodeLengthPrefixed(saltBytes),
    encodeLengthPrefixed(enc.encode(recipientFingerprint)),
  ]);
}

function decodeBase64Field(value, fieldName, expectedLength = null) {
  if (typeof value !== 'string' || value.length === 0) {
    throw new Error(`Missing or invalid ${fieldName}.`);
  }
  let bytes;
  try {
    bytes = base64ToBytes(value);
  } catch {
    throw new Error(`Invalid base64 encoding for ${fieldName}.`);
  }
  if (expectedLength !== null && bytes.byteLength !== expectedLength) {
    throw new Error(`Invalid ${fieldName} length: expected ${expectedLength} bytes.`);
  }
  if (expectedLength === null && bytes.byteLength === 0) {
    throw new Error(`Missing or empty ${fieldName}.`);
  }
  return bytes;
}

export async function generateECDHKeyPair() {
  return subtle().generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits', 'deriveKey']);
}

export async function exportECDHPublicKeyJwk(publicKey) {
  if (!publicKey || publicKey.type !== 'public' || publicKey.algorithm?.name !== 'ECDH' || publicKey.algorithm?.namedCurve !== 'P-256') {
    throw new Error('Expected an ECDH P-256 public key.');
  }
  const jwk = await subtle().exportKey('jwk', publicKey);
  return { kty: jwk.kty, crv: jwk.crv, x: jwk.x, y: jwk.y };
}

export async function importECDHPublicKeyJwk(jwk) {
  if (!jwk || typeof jwk !== 'object' || Array.isArray(jwk)) {
    throw new Error('Invalid ECDH public key JWK.');
  }
  if (jwk.kty !== 'EC' || jwk.crv !== 'P-256') {
    throw new Error('Unsupported ECDH key type or curve; expected EC P-256.');
  }
  if (typeof jwk.x !== 'string' || !jwk.x || typeof jwk.y !== 'string' || !jwk.y) {
    throw new Error('ECDH public key JWK is missing coordinates.');
  }
  if ('d' in jwk) {
    throw new Error('Refusing to import a private key where a public key is required.');
  }
  return subtle().importKey(
    'jwk',
    { kty: 'EC', crv: 'P-256', x: jwk.x, y: jwk.y },
    { name: 'ECDH', namedCurve: 'P-256' },
    true,
    [],
  );
}

export async function fingerprintECDHPublicKey(publicKey) {
  if (!publicKey || publicKey.type !== 'public' || publicKey.algorithm?.name !== 'ECDH' || publicKey.algorithm?.namedCurve !== 'P-256') {
    throw new Error('Expected an ECDH P-256 public key.');
  }
  const raw = new Uint8Array(await subtle().exportKey('raw', publicKey));
  const digest = new Uint8Array(await subtle().digest('SHA-256', raw));
  return Array.from(digest)
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

async function deriveAesKeyFromECDH(privateKey, peerPublicKey, saltBytes, usage) {
  const sharedBits = await subtle().deriveBits(
    { name: 'ECDH', public: peerPublicKey },
    privateKey,
    256,
  );
  const hkdfKey = await subtle().importKey('raw', sharedBits, 'HKDF', false, ['deriveKey']);
  return subtle().deriveKey(
    { name: 'HKDF', hash: 'SHA-256', salt: saltBytes, info: SHARING_INFO },
    hkdfKey,
    { name: 'AES-GCM', length: 256 },
    false,
    [usage],
  );
}

// Ephemeral-static ECDH P-256 provides sender forward secrecy because the fresh
// ephemeral private key is never persisted or exported. Compromise of the
// recipient's long-term private key can still decrypt previously captured
// ciphertexts paired with their ephemeral public keys.
export async function encryptForRecipient(recipientPublicKey, receiptObj) {
  const recipientFingerprint = await fingerprintECDHPublicKey(recipientPublicKey);
  const ephemeral = await generateECDHKeyPair();
  const salt = globalThis.crypto.getRandomValues(new Uint8Array(SALT_BYTES));
  const iv = globalThis.crypto.getRandomValues(new Uint8Array(IV_BYTES));
  const sharedKey = await deriveAesKeyFromECDH(ephemeral.privateKey, recipientPublicKey, salt, 'encrypt');
  const aad = buildSharingAAD(SHARING_ALG, salt, recipientFingerprint);
  const pt = new TextEncoder().encode(JSON.stringify(receiptObj));
  const ct = new Uint8Array(
    await subtle().encrypt({ name: 'AES-GCM', iv, additionalData: aad }, sharedKey, pt),
  );
  const ephemeralPublicKey = await exportECDHPublicKeyJwk(ephemeral.publicKey);
  return {
    alg: SHARING_ALG,
    salt: bytesToBase64(salt),
    iv: bytesToBase64(iv),
    ephemeral_public_key: ephemeralPublicKey,
    ciphertext: bytesToBase64(ct),
  };
}

export async function decryptFromSender(recipientPrivateKey, recipientPublicKey, envelope) {
  if (!envelope || typeof envelope !== 'object' || envelope.alg !== SHARING_ALG) {
    throw new Error(`Unsupported sharing envelope algorithm: ${envelope?.alg ?? 'unknown'}`);
  }
  const salt = decodeBase64Field(envelope.salt, 'salt', SALT_BYTES);
  const iv = decodeBase64Field(envelope.iv, 'iv', IV_BYTES);
  const ct = decodeBase64Field(envelope.ciphertext, 'ciphertext', null);
  const ephemeralPublicKey = await importECDHPublicKeyJwk(envelope.ephemeral_public_key);
  const recipientFingerprint = await fingerprintECDHPublicKey(recipientPublicKey);
  const aad = buildSharingAAD(envelope.alg, salt, recipientFingerprint);
  const sharedKey = await deriveAesKeyFromECDH(recipientPrivateKey, ephemeralPublicKey, salt, 'decrypt');
  const pt = await subtle().decrypt({ name: 'AES-GCM', iv, additionalData: aad }, sharedKey, ct);
  return JSON.parse(new TextDecoder().decode(pt));
}
