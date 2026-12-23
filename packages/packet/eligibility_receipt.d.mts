import type { SignedEligibilityReceipt } from '../consent/receipts.mjs';
export declare function serializeEligibilityReceipt(receipt: SignedEligibilityReceipt, publicJwk: JsonWebKey): string;
export declare function parseEligibilityReceipt(serialized: string): {
  receipt: SignedEligibilityReceipt;
  publicKey: JsonWebKey;
};
