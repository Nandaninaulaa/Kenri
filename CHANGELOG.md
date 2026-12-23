# Changelog

Significant user-facing changes belong here. Release entries should use the release tag and date. Keep unreleased work under **Unreleased** until it is tagged.

## Unreleased

### Fixed

- Bundle signing now binds the ECDSA P-256 signature to canonical `entries`, `rulepacks`, `kid`, and `public_key_pem`, rejects non-P-256 verification keys, and allows distinct rulepack `(id, version)` pairs (#299).
- Python SDK: `KenriApiError` keeps the `details` field, and a non-JSON error body (a proxy or gateway
  page) becomes a `KenriApiError` with the HTTP status instead of a `JSONDecodeError` (#200).
- TypeScript SDK: caller-supplied `options.headers` no longer discard the default
  `Content-Type: application/json` (#218).

### Added

- TypeScript SDK: `index.d.mts` declarations for `KenriClient`, `KenriApiError` and the documented
  request/response types, plus `generatePacket` for `POST /v1/packets` (#218).
- Global, dynamic benefits directory loaded from Supabase `workspace_live_programs` with local Go WebAssembly checks on `/programs/detail`.
- Multi-role `/workspace` (`contributor`, `moderator`, `reviewer`, `admin`, `master_admin`) with bulk CSV/JSON import, global official URL metadata extraction, interactive Eligibility Rules builder, and browser-memory BYOK AI drafting (Gemini, OpenAI, Anthropic).
- Automated WOCS issue claiming (`/claim`, `/unclaim`, `/status` with star + max-2-open-issue limit), 10-day stale expiry, and `workflow_run` PR labeling/guard support for fork PRs.
- Verification for Go WASM evaluation, rulepack mutation tests, PostgreSQL RLS policy tests, and Markdown path/anchor checks.
- Architecture decision records (`ADR-0001`–`ADR-0011`), contributor/security guides, and updated threat model.

### Changed

- Redesigned the homepage, directory, program pages and eligibility checker. Directory filters can be shared by URL, and the checker offers explicit unsure responses, answer progress and a retry state.

- The form begins blank, evaluates answers in the browser, explains missing information and clears answers on request. The checker disables evaluation after the pack's review date.
- The static build generates its required files from the repository and uses the runtime from the same Go toolchain.
- WOCS scoring checks use the organizer's exact PR labels and Kenri's issue assignment policy.

### Removed

- The demo's assumed application deadline and profile save that stored answers in local site data.
- The cache-first service worker. The migration worker clears the old cache when an existing installation updates.

### Upgrade note

Keep `/sw.js` available when upgrading a deployment from the original preview. See the [deployment guide](apps/docs/README.md#update-and-roll-back) for migration and rollback.

**Consent sharing & receipt format migration (`packages/consent`):** Sharing envelopes now require `ECDH-P256+HKDF-SHA256+AES-256-GCM` with a 16-byte `salt`, and consent receipts use recursive canonical JSON serialization (preserving nested keys and own `__proto__` properties). Legacy `ECDH-P256+AES-256-GCM` sharing envelopes and nested-payload receipts signed with the prior serializer are incompatible; callers must re-encrypt sharing envelopes and reissue affected receipts before upgrading.
