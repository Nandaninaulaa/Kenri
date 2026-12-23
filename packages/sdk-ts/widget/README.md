# Kenri Embeddable Eligibility Widget

A dependency-free Web Component powered by the local Kenri Go WebAssembly eligibility engine.

## Features

- Framework-independent integration.
- Local eligibility evaluation.
- Boolean, integer, date and money inputs.
- Dynamic forms generated from question specifications.
- Eligibility decisions and missing-input explanations.
- Review deadline protection.
- Independent widget instances.
- Shared WASM initialization.
- No analytics, tracking cookies or citizen data uploads.

## Build

From the repository root:

```sh
node scripts/build-web-assets.mjs
```

The standalone distribution is generated in `apps/web/public/widget/`.

The production static export includes the distribution in `apps/web/out/widget/`.

## Embedding

Copy the generated widget distribution into a directory served by your website.

```html
<script type="module" src="./widget/kenri-check.mjs"></script>

<kenri-check id="eligibility"></kenri-check>

<script type="module" src="./configure-check.mjs"></script>
```

In `configure-check.mjs`:

```javascript
await customElements.whenDefined("kenri-check");

const widget = document.querySelector("#eligibility");

widget.config = {
  rulepack_spec: publishedCheck.rulepack,
  review_due: publishedCheck.review_due,
  questions_spec: questions,
  criteria_spec: criteria,
};
```

Provide valid rulepack and question objects from your published program configuration. The optional criteria specification supplies human-readable condition labels.

## Supported Input Types

| Type | Form control | Engine value |
|---|---|---|
| bool | Radio buttons | Boolean |
| int | Number input | Integer |
| date | Date input | ISO date string |
| money | Number input | Integer minor units (when `currency` is set: 0, 2, or 3 decimal places per ISO 4217; exact string scaling with no floating-point error) or whole units when `currency` is omitted |

Unanswered inputs are omitted so the eligibility engine can identify missing information.

## Privacy

The widget loads static JavaScript, CSS and WebAssembly assets. Eligibility evaluation occurs entirely within the browser.

The widget does not intentionally transmit citizen answers, create tracking cookies, persist answers in browser storage or use analytics services.

Once initialized, evaluation does not require an active network connection.

The embedding website remains responsible for its own privacy practices. Shadow DOM provides component isolation, not a security boundary against host scripts.

## Review Deadline

The widget requires an explicit, valid review deadline before rendering or evaluating an eligibility check.

When embedding a published check, pass its `review_due` value alongside `rulepack_spec`. Published check manifests store this deadline separately from the rulepack.

The widget also recognizes existing review metadata within the rulepack.

Missing or invalid review deadlines are rejected. Evaluation is blocked after the review deadline has passed.

Always preserve the actual published deadline. Do not invent a future deadline to bypass review protection.

## Content Security Policy

Self-host the widget assets and use the minimum permissions required:

```http
Content-Security-Policy:
  default-src 'self';
  script-src 'self' 'wasm-unsafe-eval';
  style-src 'self' 'unsafe-inline';
  connect-src 'self';
  img-src 'self' data:;
  base-uri 'none';
  form-action 'none';
```

- `script-src 'self' 'wasm-unsafe-eval'` permits loading the ES module widget and compiling `kenri.wasm` without granting unrestricted `'unsafe-eval'`.
- `connect-src 'self'` allows fetching the self-hosted `kenri.wasm` binary (and optional rulepack JSON) from the same origin only.
- `style-src 'self' 'unsafe-inline'` allows the widget's scoped Shadow DOM `<style>` block.
- Shadow DOM isolates widget styles from the host page; it is not a security boundary against scripts running on the host page itself.

## Programmatic Local SDK (`KenriLocalClient`)

`packages/sdk-ts` exports `KenriLocalClient` with the same `evaluate` and `screen` contract as the HTTP `KenriClient`, backed by the local `kenri.wasm` engine with zero HTTP API calls:

```javascript
import { KenriLocalClient } from "./packages/sdk-ts/index.mjs";

const client = new KenriLocalClient();

const single = await client.evaluate(rulepack, answers, "2026-12-20");
// { data: { outcome, criteria, missing_inputs, ... } }

const batch = await client.screen([rulepackA, rulepackB], answers, "2026-12-20");
// { data: [decisionA, decisionB] }
```

Concurrent calls share a single WASM initialization promise. If initialization fails, the promise is cleared so subsequent calls can retry.

## Testing

The widget build and WASM smoke tests depend on generated assets in `apps/web/out/widget/`.

On a fresh checkout, build the web application before running its tests:

```sh
pnpm --dir apps/web build
pnpm --dir apps/web test
```

Alternatively, run the complete repository verification:

```sh
node scripts/verify.mjs
```

The verification script automatically builds the web application before executing its tests.

The eligibility result is informational. The issuing agency makes the final decision.