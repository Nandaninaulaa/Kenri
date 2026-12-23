export const SHARING_ALG: string;

export interface ECDHPublicKeyJwk {
  kty: string;
  crv: string;
  x: string;
  y: string;
}

export interface SharingEnvelope {
  alg: string;
  salt: string;
  iv: string;
  ephemeral_public_key: ECDHPublicKeyJwk;
  ciphertext: string;
}

export function generateECDHKeyPair(): Promise<CryptoKeyPair>;
export function exportECDHPublicKeyJwk(publicKey: CryptoKey): Promise<ECDHPublicKeyJwk>;
export function importECDHPublicKeyJwk(jwk: JsonWebKey | ECDHPublicKeyJwk): Promise<CryptoKey>;
export function fingerprintECDHPublicKey(publicKey: CryptoKey): Promise<string>;
export function encryptForRecipient(
  recipientPublicKey: CryptoKey,
  receiptObj: unknown,
): Promise<SharingEnvelope>;
export function decryptFromSender<T = unknown>(
  recipientPrivateKey: CryptoKey,
  recipientPublicKey: CryptoKey,
  envelope: SharingEnvelope,
): Promise<T>;
