# ADR-0006 · Cryptography for optional vault and consent receipts

- **Status** — Accepted
- **Date** — 2026-12-02
- **Decision owner** — SynthReaper

## Context

If a future optional feature saves a profile across sessions or shares selected claims, it must define how private data is encrypted and how the user can later identify what they consented to share.

## Decision

Use WebCrypto primitives. For passphrase encryption, derive a non-extractable AES-256 key with PBKDF2-HMAC-SHA256 and at least 600,000 iterations. Use a fresh nonce for AES-GCM encryption and retain the KDF metadata with the ciphertext. Use ECDSA P-256 with recursive canonical JSON serialization for signing consent receipts, and ECDH P-256 with HKDF-SHA256 (`kenri-receipt-sharing-v1` + 16-byte random salt) and AES-256-GCM (`ECDH-P256+HKDF-SHA256+AES-256-GCM`) for recipient-bound receipt sharing.

## Alternatives considered

Storing ordinary JSON is simple but leaves profile fields readable whenever the storage is accessible. Ed25519 was considered for receipts. P-256 matched the WebCrypto support targeted by this decision.

## Consequences

Before integrating persistence, define key lifetime, passphrase recovery behavior, deletion and cross-browser compatibility. A receipt attests to signed data from the corresponding key. A separate source must establish the truth of a claim. Receipt serialization and trust decisions matter as much as the signing algorithm.

**Breaking format migration:** Legacy sharing envelopes (`ECDH-P256+AES-256-GCM` without HKDF salt) are rejected, and receipts with nested objects signed under the earlier top-level-key `JSON.stringify` replacer produce different canonical bytes. Callers must re-encrypt sharing envelopes and reissue affected receipts before upgrading; do not fall back to the old serializer because it omitted nested payload data.

## Implementation and verification

The [vault module](../../packages/consent/vault.mjs) (PBKDF2-HMAC-SHA256 passphrase encryption, WebAuthn PRF v2 encryption, and dual-slot v3 encryption), [receipt module](../../packages/consent/receipts.mjs) (ECDSA P-256 signing and verification), and [sharing module](../../packages/consent/sharing.mjs) (ephemeral-static ECDH P-256 with `AES-GCM` AAD binding) implement the library primitives. The [consent tests](../../packages/consent/consent.test.mjs) exercise encryption, key validation, and signature handling.

In the web app (`apps/web`), the encrypted citizen vault is integrated via [`VaultPanel`](../../apps/web/src/app/programs/detail/vault-panel.tsx) (IndexedDB persistence with passphrase and WebAuthn PRF passkey unlock), and answer-free signed receipts with local ECDH handoff are integrated via [`EligibilityReceiptPanel`](../../apps/web/src/app/programs/detail/eligibility-receipt-panel.tsx). Both stay strictly inside the browser tab with zero network exfiltration.
