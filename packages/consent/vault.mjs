// ADR-0006: AES-256-GCM vault with PBKDF2-HMAC-SHA256 (>= 600,000 iterations),
// WebAuthn PRF support, AES-GCM AAD, and dual-slot DEK wrapping (#68, #261).
import { bytesToBase64, base64ToBytes } from './encoding.mjs';

export const MIN_PBKDF2_ITERATIONS = 600_000;
export const VAULT_VERSION_AAD = 2;
export const VAULT_VERSION_DUAL = 3;
const SALT_BYTES = 16;
const NONCE_BYTES = 12;
const PRF_BYTES = 32;

const subtle = () => globalThis.crypto.subtle;

function toUint8Array(value, name, expectedLength) {
  let bytes;
  if (value instanceof Uint8Array) {
    bytes = value;
  } else if (value instanceof ArrayBuffer) {
    bytes = new Uint8Array(value);
  } else if (ArrayBuffer.isView(value)) {
    bytes = new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  } else {
    throw new Error(`Missing or invalid ${name}.`);
  }
  if (expectedLength !== undefined && bytes.byteLength !== expectedLength) {
    throw new Error(`Invalid ${name} length: expected ${expectedLength} bytes.`);
  }
  return bytes;
}

function decodeExactBase64(value, name, expectedLength) {
  if (typeof value !== 'string' || value.length === 0) {
    throw new Error(`Missing or invalid ${name}.`);
  }
  let bytes;
  try {
    bytes = base64ToBytes(value);
  } catch {
    throw new Error(`Invalid base64 encoding for ${name}.`);
  }
  if (expectedLength !== null && bytes.byteLength !== expectedLength) {
    throw new Error(`Invalid ${name} length: expected ${expectedLength} bytes.`);
  }
  if (expectedLength === null && bytes.byteLength === 0) {
    throw new Error(`Missing or empty ${name}.`);
  }
  return bytes;
}

function encodeLengthPrefixed(bytes) {
  const out = new Uint8Array(4 + bytes.byteLength);
  new DataView(out.buffer).setUint32(0, bytes.byteLength, false);
  out.set(bytes, 4);
  return out;
}

function buildVaultAAD(version, kdf, iterations, saltBytes) {
  const enc = new TextEncoder();
  const parts = [
    encodeLengthPrefixed(enc.encode(String(version))),
    encodeLengthPrefixed(enc.encode(kdf)),
    encodeLengthPrefixed(enc.encode(String(iterations))),
    encodeLengthPrefixed(saltBytes),
  ];
  const total = parts.reduce((sum, part) => sum + part.byteLength, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.byteLength;
  }
  return out;
}

export async function deriveVaultKey(passphrase, saltBytes, iterations = MIN_PBKDF2_ITERATIONS) {
  if (iterations < MIN_PBKDF2_ITERATIONS || !Number.isInteger(iterations)) {
    throw new Error(`PBKDF2 iterations must be an integer >= ${MIN_PBKDF2_ITERATIONS}`);
  }
  const baseKey = await subtle().importKey(
    'raw',
    new TextEncoder().encode(passphrase),
    'PBKDF2',
    false,
    ['deriveKey'],
  );
  return subtle().deriveKey(
    { name: 'PBKDF2', salt: saltBytes, iterations, hash: 'SHA-256' },
    baseKey,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  );
}

export async function encryptVault(passphrase, profileObj, iterations = MIN_PBKDF2_ITERATIONS) {
  const salt = globalThis.crypto.getRandomValues(new Uint8Array(SALT_BYTES));
  const nonce = globalThis.crypto.getRandomValues(new Uint8Array(NONCE_BYTES));
  const key = await deriveVaultKey(passphrase, salt, iterations);
  const kdf = 'PBKDF2-HMAC-SHA256';
  const aad = buildVaultAAD(VAULT_VERSION_AAD, kdf, iterations, salt);
  const plaintext = new TextEncoder().encode(JSON.stringify(profileObj));
  const ciphertext = new Uint8Array(
    await subtle().encrypt({ name: 'AES-GCM', iv: nonce, additionalData: aad }, key, plaintext),
  );
  return {
    version: VAULT_VERSION_AAD,
    kdf,
    iterations,
    salt: bytesToBase64(salt),
    nonce: bytesToBase64(nonce),
    ciphertext: bytesToBase64(ciphertext),
  };
}

export async function decryptVault(passphrase, envelope) {
  if (!envelope || typeof envelope !== 'object') {
    throw new Error('Invalid vault envelope.');
  }
  // Explicit legacy v1 path (no version field, no AAD) for backward compatibility.
  if (envelope.version === undefined) {
    const salt = decodeExactBase64(envelope.salt, 'salt', SALT_BYTES);
    const nonce = decodeExactBase64(envelope.nonce, 'nonce', NONCE_BYTES);
    const ciphertext = decodeExactBase64(envelope.ciphertext, 'ciphertext', null);
    const key = await deriveVaultKey(passphrase, salt, envelope.iterations);
    const plainBuf = await subtle().decrypt({ name: 'AES-GCM', iv: nonce }, key, ciphertext);
    return JSON.parse(new TextDecoder().decode(plainBuf));
  }
  if (envelope.version !== VAULT_VERSION_AAD) {
    throw new Error(`Unsupported vault envelope version: ${envelope.version}`);
  }
  if (envelope.kdf !== 'PBKDF2-HMAC-SHA256') {
    throw new Error(`Unsupported vault KDF: ${envelope.kdf}`);
  }
  if (!Number.isInteger(envelope.iterations) || envelope.iterations < MIN_PBKDF2_ITERATIONS) {
    throw new Error(`PBKDF2 iterations must be an integer >= ${MIN_PBKDF2_ITERATIONS}`);
  }
  const salt = decodeExactBase64(envelope.salt, 'salt', SALT_BYTES);
  const nonce = decodeExactBase64(envelope.nonce, 'nonce', NONCE_BYTES);
  const ciphertext = decodeExactBase64(envelope.ciphertext, 'ciphertext', null);
  const key = await deriveVaultKey(passphrase, salt, envelope.iterations);
  const aad = buildVaultAAD(envelope.version, envelope.kdf, envelope.iterations, salt);
  const plainBuf = await subtle().decrypt(
    { name: 'AES-GCM', iv: nonce, additionalData: aad },
    key,
    ciphertext,
  );
  return JSON.parse(new TextDecoder().decode(plainBuf));
}

// #68, #261: WebAuthn PRF key-derivation option (strict 32-byte PRF output -> HKDF/AES-256-GCM).
export async function deriveVaultKeyFromPRF(prfOutputBytes, saltBytes) {
  const prf = toUint8Array(prfOutputBytes, 'prfOutputBytes', PRF_BYTES);
  const salt = toUint8Array(saltBytes, 'saltBytes', SALT_BYTES);
  const baseKey = await subtle().importKey('raw', prf, 'HKDF', false, ['deriveKey']);
  return subtle().deriveKey(
    { name: 'HKDF', hash: 'SHA-256', salt, info: new TextEncoder().encode('kenri-vault-v1') },
    baseKey,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  );
}

export async function encryptVaultWithPRF(prfOutputBytes, profileObj) {
  const salt = globalThis.crypto.getRandomValues(new Uint8Array(SALT_BYTES));
  const nonce = globalThis.crypto.getRandomValues(new Uint8Array(NONCE_BYTES));
  const key = await deriveVaultKeyFromPRF(prfOutputBytes, salt);
  const kdf = 'HKDF-SHA256-PRF';
  const iterations = 0;
  const aad = buildVaultAAD(VAULT_VERSION_AAD, kdf, iterations, salt);
  const plaintext = new TextEncoder().encode(JSON.stringify(profileObj));
  const ciphertext = new Uint8Array(
    await subtle().encrypt({ name: 'AES-GCM', iv: nonce, additionalData: aad }, key, plaintext),
  );
  return {
    version: VAULT_VERSION_AAD,
    kdf,
    iterations,
    salt: bytesToBase64(salt),
    nonce: bytesToBase64(nonce),
    ciphertext: bytesToBase64(ciphertext),
  };
}

export async function decryptVaultWithPRF(prfOutputBytes, envelope) {
  if (!envelope || typeof envelope !== 'object' || envelope.version !== VAULT_VERSION_AAD) {
    throw new Error('Invalid PRF vault envelope version.');
  }
  if (envelope.kdf !== 'HKDF-SHA256-PRF' || envelope.iterations !== 0) {
    throw new Error('Invalid PRF vault envelope metadata.');
  }
  const salt = decodeExactBase64(envelope.salt, 'salt', SALT_BYTES);
  const nonce = decodeExactBase64(envelope.nonce, 'nonce', NONCE_BYTES);
  const ciphertext = decodeExactBase64(envelope.ciphertext, 'ciphertext', null);
  const key = await deriveVaultKeyFromPRF(prfOutputBytes, salt);
  const aad = buildVaultAAD(envelope.version, envelope.kdf, envelope.iterations, salt);
  const plainBuf = await subtle().decrypt(
    { name: 'AES-GCM', iv: nonce, additionalData: aad },
    key,
    ciphertext,
  );
  return JSON.parse(new TextDecoder().decode(plainBuf));
}

async function wrapRawDEK(wrappingKey, rawDEK, kdf, iterations, salt) {
  const nonce = globalThis.crypto.getRandomValues(new Uint8Array(NONCE_BYTES));
  const aad = buildVaultAAD(VAULT_VERSION_DUAL, kdf, iterations, salt);
  const wrapped = new Uint8Array(
    await subtle().encrypt({ name: 'AES-GCM', iv: nonce, additionalData: aad }, wrappingKey, rawDEK),
  );
  return {
    kdf,
    iterations,
    salt: bytesToBase64(salt),
    nonce: bytesToBase64(nonce),
    wrapped_dek: bytesToBase64(wrapped),
  };
}

async function unwrapRawDEK(wrappingKey, slot, expectedKdf) {
  if (!slot || typeof slot !== 'object' || slot.kdf !== expectedKdf) {
    throw new Error('Invalid vault key slot.');
  }
  const salt = decodeExactBase64(slot.salt, 'salt', SALT_BYTES);
  const nonce = decodeExactBase64(slot.nonce, 'nonce', NONCE_BYTES);
  const wrapped = decodeExactBase64(slot.wrapped_dek, 'wrapped_dek', null);
  const aad = buildVaultAAD(VAULT_VERSION_DUAL, slot.kdf, slot.iterations, salt);
  const rawBuf = await subtle().decrypt(
    { name: 'AES-GCM', iv: nonce, additionalData: aad },
    wrappingKey,
    wrapped,
  );
  return new Uint8Array(rawBuf);
}

async function decryptDualData(rawDEK, data) {
  if (!data || typeof data !== 'object') {
    throw new Error('Invalid dual-slot vault data.');
  }
  const nonce = decodeExactBase64(data.nonce, 'nonce', NONCE_BYTES);
  const ciphertext = decodeExactBase64(data.ciphertext, 'ciphertext', null);
  const dek = await subtle().importKey('raw', rawDEK, { name: 'AES-GCM', length: 256 }, false, ['decrypt']);
  const plainBuf = await subtle().decrypt({ name: 'AES-GCM', iv: nonce }, dek, ciphertext);
  return JSON.parse(new TextDecoder().decode(plainBuf));
}

export async function encryptVaultDualSlot(profileObj, { passphrase, prfOutputBytes, iterations = MIN_PBKDF2_ITERATIONS } = {}) {
  if (!passphrase && !prfOutputBytes) {
    throw new Error('At least one wrapping slot (passphrase or prfOutputBytes) is required.');
  }
  const rawDEK = globalThis.crypto.getRandomValues(new Uint8Array(32));
  const dek = await subtle().importKey('raw', rawDEK, { name: 'AES-GCM', length: 256 }, false, ['encrypt']);
  const dataNonce = globalThis.crypto.getRandomValues(new Uint8Array(NONCE_BYTES));
  const plaintext = new TextEncoder().encode(JSON.stringify(profileObj));
  const ciphertext = new Uint8Array(
    await subtle().encrypt({ name: 'AES-GCM', iv: dataNonce }, dek, plaintext),
  );

  const slots = {};
  if (passphrase) {
    const salt = globalThis.crypto.getRandomValues(new Uint8Array(SALT_BYTES));
    const key = await deriveVaultKey(passphrase, salt, iterations);
    slots.passphrase = await wrapRawDEK(key, rawDEK, 'PBKDF2-HMAC-SHA256', iterations, salt);
  }
  if (prfOutputBytes) {
    const salt = globalThis.crypto.getRandomValues(new Uint8Array(SALT_BYTES));
    const key = await deriveVaultKeyFromPRF(prfOutputBytes, salt);
    slots.prf = await wrapRawDEK(key, rawDEK, 'HKDF-SHA256-PRF', 0, salt);
  }

  return {
    version: VAULT_VERSION_DUAL,
    data: {
      nonce: bytesToBase64(dataNonce),
      ciphertext: bytesToBase64(ciphertext),
    },
    slots,
  };
}

export async function decryptVaultDualSlotWithPassphrase(passphrase, envelope) {
  if (!envelope || envelope.version !== VAULT_VERSION_DUAL || !envelope.slots?.passphrase) {
    throw new Error('Vault does not contain a valid passphrase slot.');
  }
  const slot = envelope.slots.passphrase;
  const salt = decodeExactBase64(slot.salt, 'salt', SALT_BYTES);
  const key = await deriveVaultKey(passphrase, salt, slot.iterations);
  const rawDEK = await unwrapRawDEK(key, slot, 'PBKDF2-HMAC-SHA256');
  return decryptDualData(rawDEK, envelope.data);
}

export async function decryptVaultDualSlotWithPRF(prfOutputBytes, envelope) {
  if (!envelope || envelope.version !== VAULT_VERSION_DUAL || !envelope.slots?.prf) {
    throw new Error('Vault does not contain a valid passkey PRF slot.');
  }
  const slot = envelope.slots.prf;
  const salt = decodeExactBase64(slot.salt, 'salt', SALT_BYTES);
  const key = await deriveVaultKeyFromPRF(prfOutputBytes, salt);
  const rawDEK = await unwrapRawDEK(key, slot, 'HKDF-SHA256-PRF');
  return decryptDualData(rawDEK, envelope.data);
}
