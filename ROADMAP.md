# Roadmap

Kenri is a privacy-first, global public-benefits eligibility platform: eligibility evaluation runs locally in the browser via Go WebAssembly with zero personal data leaving the device, backed by a moderated, multi-role cloud workspace (`Supabase`) for authoring, reviewing, and publishing official programs worldwide.

This roadmap reflects the current state of the repository and aligns with our active [GitHub Milestones](https://github.com/SynthReaper/Kenri/milestones).

## What exists today

| Area | Current state |
| --- | --- |
| **Public portal & local checker** | Next.js static export (`apps/web`) loading global programs from `workspace_live_programs` (`Supabase`), evaluating eligibility locally in Go WebAssembly (`kenri.wasm`) on `/programs/detail`, and enforcing zero-exfiltration guarantees. |
| **Multi-role workspace** | `/workspace` supports `contributor`, `moderator`, `reviewer`, `admin`, and `master_admin` roles, bulk CSV/JSON import, official URL metadata extraction, an interactive Eligibility Rules builder, and browser-memory BYOK AI drafting (Gemini, OpenAI, Anthropic). |
| **Rules engine & corpus** | Deterministic 3-valued logic Go engine (`packages/engine`), conformance fixtures (`spec/conformance`), CLI tooling (`tools/rulepack-lint`, `tools/rulepack-test`, `tools/rulepack-diff`, `tools/bundle`, `tools/scheme-scaffold`), and multi-region rulepacks (`rulepacks/` across UK, US, IN, CA, EU). |
| **Companion services & SDKs** | Tier 1 Go API (`apps/api`), source-change monitor (`apps/monitor`), packet worker (`apps/worker-packet`), ECDSA P-256 consent/vault primitives (`packages/consent`), application packet builders (`packages/packet`), and TypeScript/Python SDKs (`packages/sdk-ts`, `packages/sdk-py`). |
| **CI, security & WOCS automation** | Automated Go/Web/RLS verification, CodeQL, `govulncheck`, `gitleaks`, Markdown link/anchor checks, and WOCS `/claim` / `/unclaim` / `/status` lifecycle automation. |

## Active milestones

### M1: Reviewed Rulepack Catalog & Verification
*Goal: Expand and independently verify global rulepacks with deterministic conformance and boundary tests.*

- Author and review regional public benefit rulepacks across Africa, Asia, Europe, and Latin America (`rulepacks/`).
- Enforce signed bundle verification and key-rotation documentation in `tools/bundle`.
- Keep Go engine and browser WASM evaluation outputs 100% aligned against shared JSON conformance fixtures (`spec/conformance`).

### M2: Dynamic Workspace, Moderator & BYOK AI
*Goal: Make `/workspace` a complete, self-serve editorial pipeline for contributors, moderators, and admins.*

- **Authoring & validation:** Validate BYOK AI-generated `rulepack_spec` payloads in Go WASM before loading drafts, support `exclude` and `verify` document-checklist criteria, and allow live rule testing with min/max bounds and condition removal.
- **Bulk & multi-country intake:** Downloadable CSV/JSON templates with row-by-row validation previews, plus multi-country source importers beyond GOV.UK (Data.gov, Canada, India NSP, EU).
- **Moderation & lifecycle:** Moderator bulk-triage actions (multi-select approve / request changes), in-place revision drafts for live listings without downtime, editorial coverage/freshness dashboards, and admin team search/role filtering.

### M3: Accessibility, Multi-Locale & Citizen UX
*Goal: Deliver a fast, accessible, multilingual citizen experience without compromising local privacy.*

- **Multi-scheme screening:** Local Life-Event screening across all regional programs in `kenri.wasm` without transmitting answers.
- **Input & output polish:** Support `date` and `money` input types on `/programs/detail`, preserve search/region filters on navigation, and generate print-friendly official next-steps checklists free of personal answers.
- **Global reach & A11y:** Global region grouping with ISO/local country search aliases, complete Hindi (`hi`) and Spanish (`es`) translations, and WCAG 2.2 AA keyboard and screen-reader compliance across `/programs/detail` and `/workspace`.

### M4: Source Freshness & Production Operations
*Goal: Keep live program rules accurate over time and package Kenri for external distribution.*

- **Automated freshness:** Connect `apps/monitor` source-diff, robots-policy enforcement, and `review_by` checks to automatically flag stale live programs for moderator review.
- **Embeddable distribution:** Package the local Go WASM checker as an embeddable, zero-tracking widget (`packages/sdk-ts` / `apps/web`) for partner civic portals.
- **Production API & release discipline:** Wire `apps/api` rate-limiting/metrics middleware, align OpenAPI `/v1/screen` & `/v1/packets` conformance (`oasdiff`), and maintain hosted Vercel + Supabase RLS verification.

### M5: Global Rulepacks, Multi-Currency & Household Engine
*Goal: Expand Kenri's DSL, WASM runtime, and tooling to model real-world household and multi-currency programs worldwide.*

- **Engine & WASM expressiveness:** Wire `Money`/`Decimal` currency comparisons, unary negative/decimal DSL literals, calendar-strict date validation, and OpenFisca household/group entities alongside counterfactual hints in `kenri.wasm`.
- **Rulepack authoring & validation:** Support nested household objects in `rpfile.Load`, AST expression & recursion checks in `rulepack-lint`, and starter `0.1.0.yaml` generation with path sanitization in `scheme-scaffold`.
- **Global coverage:** Expand reviewed rulepacks across Latin America, Africa, Asia-Pacific, and Europe with regional search aliases and multi-country importers.

### M6: Partner SDKs, Encrypted Citizen Vault & Packet Delivery
*Goal: Deliver offline-first PWA resilience, encrypted local citizen profiles, and verified application packet workflows.*

- **Encrypted local vault:** Harden `vault-idb.ts` and wire `packages/consent` (WebCrypto `Uint8Array`, recursive canonical JSON receipts, HKDF sharing, and WebAuthn PRF) for optional local profile reuse with a 1-click wipe.
- **Offline PWA & signed bundles:** Replace the service worker stub with offline-first WASM/catalog caching, installable `manifest.webmanifest`, and WebCrypto SHA-256 + ECDSA P-256 bundle verification.
- **Packet & SDK hardening:** Harden `packages/packet` (RFC 5545 ICS folding/CRLF safety, printable packets) and `packages/sdk-py` / `packages/sdk-ts` test & error-handling coverage.

### M7: Next-Gen Trust, Proof & Citizen Experience
*Goal: Deliver graphical QR receipts, passkey-backed local vaults, encrypted caseworker sharing, temporal/cliff-effect modeling, and RTL locales.*

- **QR & URL-fragment receipts:** Local SVG/canvas QR generation, camera/file scanning, compact encoding, and `#receipt=` fragment handoff with zero server logging.
- **Passkey vault & encrypted sharing:** WebAuthn PRF dual-slot DEK wrapping with AES-GCM AAD, per-program vault deletion, and ephemeral-static ECDH forward-secret caseworker handoff.
- **Packets, reminders & accessibility:** Downloadable printable HTML packets (CSP-protected), RFC 5545 `.ics` renewal reminders with `VALARM`, plain-language read-aloud (`speechSynthesis`), and first RTL locales (`ar`, `ur`) with full panel/workspace i18n.
- **Temporal & cliff-effect simulation:** `ParameterValue.To` sunset dates, `Simulate(rp, in, from, to, step)`, `Decimal` + 2-variable counterfactual search, and cliff curves in the What-If explorer.

### M8: Production Hardening, Supply Chain & Federation
*Goal: Close integration, signing, monitoring, fuzzing, and contract gaps across backend services and CI/CD.*

- **API ↔ worker-packet integration:** Graceful shutdown, internal auth, `/readyz`/`/metrics`, and template caching in `apps/worker-packet`, wired to `apps/api` `POST /v1/packets` with `no-store` / `nosniff` headers.
- **Signing & provenance:** Persistent `-key` / `kid` signing in `tools/bundle`, deterministic manifest ordering, path-traversal checks, and SHA-256 checksums/SBOM in `release.yml`.
- **Stateful monitoring & SSRF safety:** CGNAT (`100.64.0.0/10`) SSRF blocking, bounded caches, deduplicated issue alerts in `monitor-freshness.yml`, and freshness badges in `apps/web`.
- **Engine safety, CI contracts & SDK parity:** Checked `int64` arithmetic, `Decimal` `sum()`, expanded fuzz targets, SHA-pinned workflows, OpenAPI validation, `KenriLocalClient` error throwing, `wasm-loader.mjs` SRI checks, and Python SDK parity.

## Expansion Divisions

- **Signed, Answer-Free Eligibility Receipts:** Generate ES256-signed receipts (`{ scheme_id, version, rulepack_digest, decision_digest, outcome, as_of }`) containing zero personal answers so caseworkers and partner portals can verify pre-screens offline or via QR code.
- **Air-Gapped Field-Worker Mode:** Cache WebCrypto-verified regional rulepack bundles and `kenri.wasm` in IndexedDB for zero-connectivity screening by NGOs and rural clinics.
- **Embeddable Zero-Tracking Partner Widget:** Package `<kenri-check>` and a local WASM SDK mode (`KenriLocalClient`) so municipal and university portals can embed private checks with one script tag.
- **Stateful Official-Source Watchtower:** Upgrade `apps/monitor` with `rpfile.Load`, `ETag`/`If-Modified-Since` conditional GETs, per-origin `robots.txt` caching, and automated GitHub/webhook change alerts.
- **Local "What-If" Sensitivity & Program Comparison:** Side-by-side comparison of saved programs and local threshold-sensitivity exploration powered by `kenri.wasm`.

## Future horizon (`Later`)

- **Community-maintained regional registries:** Federated publisher-key pinning and air-gapped rulepack distribution for municipal and NGO field deployments.
- **Expanded RTL & regional language coverage:** Additional locales beyond `en`, `hi`, `es`, `bn`, and `ta` with full RTL layout support.

## Get involved

- Browse open tasks in [GitHub Issues](https://github.com/SynthReaper/Kenri/issues) or check [Milestones](https://github.com/SynthReaper/Kenri/milestones).
- Review the [Contributor Guide](CONTRIBUTING.md) and [WOCS Starter Backlog](docs/wocs/starter-backlog.md) before claiming an issue.
- Read [Architecture Decision Records](docs/adr/README.md) and the [Changelog](CHANGELOG.md) for historical context.
