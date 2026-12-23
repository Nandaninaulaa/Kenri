# ADR-0008 · Verify the origin and integrity of distributed rulepacks

- **Status** — Accepted
- **Date** — 2026-12-02
- **Decision owner** — SynthReaper

## Context

If different jurisdictions and third-party mirrors serve rulepacks, a browser must identify the publisher it trusts and verify the exact payload before evaluating it. A hash from the same untrusted source cannot establish publisher identity by itself.

## Decision

Design per-jurisdiction manifests with SHA-256 digests and ECDSA P-256 signatures. The verifier should use an independently trusted public key and check the downloaded rulepack bytes against the signed manifest. Define rotation, expiry and rollback as part of a release design.

## Alternatives considered

A single unsigned JSON bundle simplifies delivery for a preview. It expands asset size as the corpus grows and puts the entire trust decision on the hosting origin. Per-jurisdiction signing adds operational overhead and allows a deployed verifier to make a stronger independent integrity check.

## Current implementation and verification

The [bundle CLI](../../tools/bundle/main.go) signs a canonical payload covering entry digests, embedded rulepacks, `kid`, and `public_key_pem` with ECDSA P-256. Verification requires a P-256 public key and checks that signature. Distinct `(id, version)` pairs are allowed; duplicate pairs are rejected. The CLI still expects the verifier to use an independently trusted public key rather than treating the embedded PEM as a trust root.

The public [asset builder](../../scripts/build-web-assets.mjs) publishes an explicit set of JSON rulepacks and trusts the HTTPS origin to deliver it. The [WASM test](../../apps/web/tests/wasm-preview.test.mjs) verifies behavior of the exported files. End-to-end payload verification, pinned publisher keys and release signing are future work.
