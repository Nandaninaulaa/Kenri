export interface EligibilityReceiptPayload {
  scheme_id: string;
  version: string;
  rulepack_digest: string;
  decision_digest: string;
  outcome: 'eligible' | 'ineligible' | 'needs_info' | 'not_in_force';
  as_of: string;
}
export interface SignedEligibilityReceipt {
  alg: 'ES256';
  payload: EligibilityReceiptPayload;
  signature: string;
}
export declare const ELIGIBILITY_RECEIPT_FIELDS: readonly string[];
export declare function generateReceiptKeyPair(): Promise<CryptoKeyPair>;
export declare function eligibilityReceiptPayload(decision: object): EligibilityReceiptPayload;
export declare function validEligibilityReceiptPayload(payload: unknown): payload is EligibilityReceiptPayload;
export declare function signEligibilityReceipt(privateKey: CryptoKey, decision: object): Promise<SignedEligibilityReceipt>;
export declare function verifyEligibilityReceipt(publicKey: CryptoKey, receipt: SignedEligibilityReceipt): Promise<boolean>;
export declare function exportReceiptPublicKeyJwk(publicKey: CryptoKey): Promise<JsonWebKey>;
export declare function importReceiptPublicKeyJwk(jwk: JsonWebKey): Promise<CryptoKey>;
export declare function exportReceiptPublicKeySpki(publicKey: CryptoKey): Promise<string>;
export declare function importReceiptPublicKeySpki(encoded: string): Promise<CryptoKey>;
