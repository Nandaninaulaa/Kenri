# AGENTS.md — Kenri Repository Guide

Kenri is a privacy-first, global public-benefits eligibility platform. Eligibility checks run locally in the browser via Go WebAssembly (`kenri.wasm`) with zero personal data leaving the user's device, backed by a moderated, multi-role Supabase workspace for authoring, reviewing, and publishing official programs worldwide.

## Repository Layout

| Path | Purpose |
| --- | --- |
| `packages/engine` | Deterministic 3-valued logic Go evaluation engine + WASM entrypoint (`kenri.wasm`) |
| `packages/consent`, `packages/packet` | ECDSA P-256 consent/vault primitives and application packet builders |
| `packages/sdk-ts`, `packages/sdk-py` | TypeScript and Python SDKs |
| `apps/web` | Next.js static export (`output: "export"`), dynamic Supabase directory (`/` & `/programs/detail`), and multi-role `/workspace` |
| `apps/api`, `apps/monitor`, `apps/worker-packet` | Tier-1 Go API, official-source diff/freshness monitor, and packet worker |
| `rulepacks/` | Global YAML rulepacks and fixtures |
| `spec/conformance/` | Shared JSON conformance fixtures enforced across Go and WASM |
| `tools/` | CLI utilities (`rulepack-lint`, `rulepack-test`, `rulepack-diff`, `bundle`, `scheme-scaffold`) |
| `supabase/` | Database migrations and RLS policies |
| `scripts/` | Build, link-check (`check-doc-links.mjs`), local dev proxy (`dev-local.mjs`), and CI verification (`verify.mjs`) |
| `.github/` | Workflows, issue/PR templates, and WOCS guard (`wocs-guard.js`) |

## Core Architectural & Security Invariants

1. **Privacy & Zero-Exfiltration:** Eligibility answers must stay inside the browser tab. Never send user answers to backend APIs or analytics. BYOK AI keys in `/workspace` must remain in memory only (`tab` lifetime, never `localStorage` or persisted).
2. **Dynamic Global Directory (Zero Hardcoding):** Public listings on `/` and `/programs/detail` load dynamically from Supabase (`workspace_live_programs`). Do not reintroduce hardcoded country/program catalogs or UK-only assumptions.
3. **Engine & Conformance Parity:** Changes to evaluation semantics in `packages/engine` must keep Go tests and browser WASM outputs 100% aligned with `spec/conformance/`. Test ordinary, boundary, and `unknown`/missing-input cases.
4. **Supabase / PostgreSQL RLS:**
   - Every `SECURITY DEFINER` function must set `SET search_path = ''` and use schema-qualified table references (`public.*`, `auth.*`).
   - Wrap `auth.uid()` as scalar `(SELECT auth.uid())`.
   - Do not use `FOR ALL` policies on tables with lifecycle status columns; enforce state transitions through `SECURITY DEFINER` functions with caller validation.
5. **GitHub Actions Security:**
   - Pin all third-party actions to full commit SHAs (never mutable tags like `@v4`).
   - Declare explicit least-privilege `permissions` on every job and `permissions: {}` at workflow top level.
   - Never use `pull_request_target` (restricted by default on public repositories) or check out untrusted PR code in privileged workflows.

## Local Development & Verification

Run commands from the repository root (`d:\Projects\Kenri` or repo root) unless noted otherwise:

- **Full local verification (CI parity):**
  - `node scripts/verify.mjs` (or `node scripts/verify.mjs --no-race` if no C compiler is available for `-race`)
- **Go modules:**
  - `go test ./packages/engine/... ./apps/api/... ./apps/monitor/... ./apps/worker-packet/... ./tools/...`
- **Rulepacks:**
  - `go run ./tools/rulepack-lint ./rulepacks`
  - `go run ./tools/rulepack-test --mutate ./rulepacks`
- **Web (`apps/web`):**
  - `pnpm --dir apps/web build`
  - `pnpm --dir apps/web typecheck`
  - `pnpm --dir apps/web test`
  - Local full-stack dev proxy (with `/workspace-api` Supabase proxy): `node scripts/dev-local.mjs`
- **Docs & Automation:**
  - `node scripts/check-doc-links.mjs`
  - `node --test .github/scripts/wocs-guard.test.js`

## Shipped Capabilities & CI Workflows

- **Engine, API & Workers:** `CompiledRulepack`, exact `Decimal` arithmetic (`decimal literals` and unary minus), `KenriLocalClient` with currency-aware money parsing, signed answer-free eligibility receipts, stateful `apps/monitor` watchtower, and `worker-packet` symlink jail with `RenderPacket`.
- **Web (`/`, `/programs/detail`, `/workspace`):** Encrypted citizen vault (`VaultPanel`), What-If sensitivity explorer & saved program comparison, 5-locale i18n with RTL-ready logical CSS, printable official next-steps checklist, and in-place revision drafts for live listings.
- **Key CI Workflows (`.github/workflows/`):**
  - Verification & budgets: `verify-all.yml`, `rulepack-diff.yml`, `wasm-budget.yml`, `fuzz.yml`, `actionlint.yml`, `openapi-lint.yml`, `workspace-db.yml`.
  - Security, release & ops: `codeql.yml` (SHA-pinned), `security.yml` (`gitleaks` + `govulncheck`), `release.yml` (`kenri.wasm` + `SHA256SUMS.txt`), `monitor-freshness.yml`, `deploy-vercel.yml`, `import-benefits.yml`.

## Git, PR & WOCS Workflow Rules

- **No DCO sign-off required:** Standard commits (`git commit -m "..."`) are accepted; `Signed-off-by` trailers are not required.
- **Linked Issue:** Every contributor PR must reference an open, assigned issue via `Closes #N` (or `Fixes #N` / `Resolves #N`).
- **WOCS Label-Before-Merge:** Before merging any WOCS contributor PR, ensure it carries `wocs` and exactly one difficulty label (`level 1`, `level 2`, or `level 3`).
- **Issue & PR Lifecycle:**
  - Claiming: Star `SynthReaper/Kenri` and comment `/claim` on an unassigned issue (max 2 open assigned issues per contributor).
  - Reminders & Unassignment: Assigned issues receive a check-in reminder after **3 days** of inactivity (without a `status/stale` label) and are automatically unassigned after **5 days** without a linked open PR.
  - PR Review & Closure: CodeRabbit automatically reviews non-draft PRs once when opened (`.coderabbit.yaml`: `reviews.auto_review.enabled: true`, `auto_incremental_review: false`, `drafts: false`); follow-up pushes skip incremental auto-review to preserve quota. Reviewed PRs with **5+ days** of no author commit or reply are closed automatically, and closing an unmerged PR unassigns its author from linked open issues.
