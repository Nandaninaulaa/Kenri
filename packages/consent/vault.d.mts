export interface VaultEnvelope {
  version?: number;
  kdf: string;
  iterations: number;
  salt: string;
  nonce: string;
  ciphertext: string;
}

export interface VaultKeySlot {
  kdf: string;
  iterations: number;
  salt: string;
  nonce: string;
  wrapped_dek: string;
}

export interface DualSlotVaultEnvelope {
  version: number;
  data: {
    nonce: string;
    ciphertext: string;
  };
  slots: {
    passphrase?: VaultKeySlot;
    prf?: VaultKeySlot;
  };
}

export interface DualSlotOptions {
  passphrase?: string;
  prfOutputBytes?: Uint8Array | ArrayBuffer;
  iterations?: number;
}

export declare const MIN_PBKDF2_ITERATIONS: number;
export declare const VAULT_VERSION_AAD: number;
export declare const VAULT_VERSION_DUAL: number;

export declare function deriveVaultKey(
  passphrase: string,
  saltBytes: Uint8Array | ArrayBuffer,
  iterations?: number,
): Promise<CryptoKey>;

export declare function encryptVault(
  passphrase: string,
  profile: unknown,
  iterations?: number,
): Promise<VaultEnvelope>;

export declare function decryptVault(
  passphrase: string,
  envelope: VaultEnvelope,
): Promise<unknown>;

export declare function deriveVaultKeyFromPRF(
  prfOutputBytes: Uint8Array | ArrayBuffer,
  saltBytes: Uint8Array | ArrayBuffer,
): Promise<CryptoKey>;

export declare function encryptVaultWithPRF(
  prfOutputBytes: Uint8Array | ArrayBuffer,
  profile: unknown,
): Promise<VaultEnvelope>;

export declare function decryptVaultWithPRF(
  prfOutputBytes: Uint8Array | ArrayBuffer,
  envelope: VaultEnvelope,
): Promise<unknown>;

export declare function encryptVaultDualSlot(
  profile: unknown,
  options: DualSlotOptions,
): Promise<DualSlotVaultEnvelope>;

export declare function decryptVaultDualSlotWithPassphrase(
  passphrase: string,
  envelope: DualSlotVaultEnvelope,
): Promise<unknown>;

export declare function decryptVaultDualSlotWithPRF(
  prfOutputBytes: Uint8Array | ArrayBuffer,
  envelope: DualSlotVaultEnvelope,
): Promise<unknown>;
