# Printable packet and form templates

Use `buildPrintablePacketHtml(decision, scheme, { lang, dir, labels })` for a
client-side printable summary. The third argument is optional. The default is
English, left-to-right and uses the existing English heading labels.

```js
import { buildPrintablePacketHtml } from './pdf_export.mjs';

const html = buildPrintablePacketHtml(decision, scheme, {
  lang: 'ar',
  dir: 'rtl',
  labels: {
    documentTitle: 'ملخص الطلب',
    checklist: 'المستندات',
    'v.enrolment_certificate': 'شهادة التسجيل',
  },
});
```

The caller chooses the direction and provides translations from public locale
resources. A valid locale is canonicalized; invalid or absent language tags
fall back to `en`, and any direction other than `rtl` falls back to `ltr`.
Scheme names use the exact locale, its base language, then English or the
existing title/ID fallback. Headings fall back to English. Checklist
translations use the verify item's `text_key`; missing or blank translations
fall back to its readable label, humanized key/ID, or `documentToVerify`.
This does not automatically translate the authority, description, or decision.

Metadata and labels are escaped, links are restricted to HTTP(S) and no external
resources are loaded. Pass only public translation labels, not profile values.
Printable HTML does not include eligibility answers or mapped form fields.

## Declarative mappings

[Form templates](../form-templates) map the shipped rulepack inputs to named
packet fields. Their scheme IDs and versions are pinned to the rulepack YAML.
The three new mappings target the draft v0.1.0 rulepacks for Universal Credit,
SNAP and the Canadian Dental Care Plan. They are **Kenri mappings, not official
application form definitions** or verification of a scheme's draft eligibility
rules. Currency-labelled income fields retain the input's amount and currency
context; no conversion is performed.

Both the local mapper and the opt-in packet worker use `from` and `required`.
The two dental pension-related answers are optional individually because the
draft rulepack allows alternatives; the engine, not the template, determines
eligibility. Form values must not be copied into the printable HTML or sent to
a worker without the applicable data-handling agreement.
