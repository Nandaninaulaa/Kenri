import test from 'node:test';
import assert from 'node:assert/strict';
import { buildChecklist } from './checklist.mjs';
import { buildDeadlineICS } from './ics.mjs';
import { mapProfileToForm } from './form_fill.mjs';
import { buildPrintablePacket, buildPrintablePacketHtml, escapeHtml, safeHttpUrl } from './pdf_export.mjs';
import fs from 'node:fs';
import {
  decodeReceiptFragment,
  encodeReceiptFragment,
  parseEligibilityReceipt,
  serializeEligibilityReceipt,
} from './eligibility_receipt.mjs';
import { generateReceiptKeyPair, signEligibilityReceipt } from '../consent/receipts.mjs';

test('buildChecklist extracts verify items with source and clause', () => {
  const res = buildChecklist({
    scheme_id: 'in.example.merit-scholarship',
    version: '0.2.0',
    outcome: 'eligible',
    as_of: '2026-06-01',
    verify: [
      { id: 'enrolment-certificate', text_key: 'v.enrolment_certificate', source_id: 'notif', clause: '5(a)' },
    ],
  });
  assert.equal(res.items.length, 1);
  assert.match(res.markdown, /Clause 5\(a\)/);
});

test('buildDeadlineICS generates valid RFC 5545 calendar event', () => {
  const ics = buildDeadlineICS({
    uid: 'kenri-123@local',
    summary: 'Scholarship Deadline, Phase 1',
    description: 'Submit packet\nBring certificate',
    dateISO: '2026-10-31',
  });
  assert.match(ics, /BEGIN:VCALENDAR/);
  assert.match(ics, /DTSTART;VALUE=DATE:20261031/);
  assert.match(ics, /SUMMARY:Scholarship Deadline\\, Phase 1/);
  assert.match(ics, /END:VCALENDAR/);
});

test('buildDeadlineICS does not let a CR or CRLF inject a property (#184)', () => {
  const ics = buildDeadlineICS({
    uid: 'kenri-123@local',
    summary: 'Deadline\r\nATTENDEE:mailto:attacker@example.com',
    description: 'Line one\rLine two\r\nLine three',
    dateISO: '2026-10-31',
  });
  assert.ok(!ics.includes('\r\nATTENDEE:'), 'a CRLF in the summary added an ATTENDEE line');
  assert.match(ics, /SUMMARY:Deadline\\nATTENDEE:mailto:attacker@example\.com/);
  assert.match(ics, /DESCRIPTION:Line one\\nLine two\\nLine three/);
});

test('buildDeadlineICS folds every content line at 75 octets (#184)', () => {
  const ics = buildDeadlineICS({
    uid: 'kenri-123@local',
    summary: 'A'.repeat(100),
    description: 'B'.repeat(200),
    dateISO: '2026-10-31',
  });
  const lines = ics.split('\r\n');
  for (const line of lines) {
    assert.ok(Buffer.byteLength(line, 'utf8') <= 75, `line is ${Buffer.byteLength(line, 'utf8')} octets: ${line}`);
  }
  const unfolded = ics.replace(/\r\n /g, '');
  assert.ok(unfolded.includes('SUMMARY:' + 'A'.repeat(100)), 'the folded summary does not unfold');
  assert.ok(unfolded.includes('DESCRIPTION:' + 'B'.repeat(200)), 'the folded description does not unfold');
});

test('buildDeadlineICS folds on octet boundaries, not inside a UTF-8 character (#184)', () => {
  const summary = 'é'.repeat(60);
  const ics = buildDeadlineICS({
    uid: 'kenri-123@local',
    summary,
    description: 'ok',
    dateISO: '2026-10-31',
  });
  const lines = ics.split('\r\n');
  for (const line of lines) {
    assert.ok(Buffer.byteLength(line, 'utf8') <= 75, `line is ${Buffer.byteLength(line, 'utf8')} octets`);
    assert.ok(!line.includes('\ufffd'), 'a multi-byte character was cut in half');
  }
  assert.ok(ics.replace(/\r\n /g, '').includes('SUMMARY:' + summary), 'the folded summary does not unfold');
});

test('buildDeadlineICS rejects dates that do not exist (#297)', () => {
  for (const dateISO of ['2026-02-31', '2026-13-45', '2023-02-29', '2026-04-31', '2026-00-10', 'not-a-date']) {
    assert.throws(
      () => buildDeadlineICS({ uid: 'kenri-123@local', summary: 'Deadline', description: 'ok', dateISO }),
      /Invalid ISO date/,
      `accepted invalid date: ${dateISO}`,
    );
  }
});

test('buildDeadlineICS emits DTEND as the next day, incl. leap and year rollover (#297)', () => {
  const base = { uid: 'kenri-123@local', summary: 'Deadline', description: 'ok' };
  assert.match(buildDeadlineICS({ ...base, dateISO: '2026-10-31' }), /DTEND;VALUE=DATE:20261101/);
  assert.match(buildDeadlineICS({ ...base, dateISO: '2024-02-29' }), /DTEND;VALUE=DATE:20240301/);
  assert.match(buildDeadlineICS({ ...base, dateISO: '2026-12-31' }), /DTEND;VALUE=DATE:20270101/);
});

test('buildDeadlineICS adds an optional VALARM reminder (#297)', () => {
  const base = { uid: 'kenri-123@local', summary: 'Deadline', description: 'ok', dateISO: '2026-10-31' };
  assert.ok(!buildDeadlineICS(base).includes('BEGIN:VALARM'), 'VALARM emitted without a reminder');
  const ics = buildDeadlineICS({ ...base, reminderDaysBefore: 3 });
  assert.match(ics, /BEGIN:VALARM\r\nACTION:DISPLAY\r\nTRIGGER:-P3D\r\nDESCRIPTION:Deadline\r\nEND:VALARM/);
  assert.match(buildDeadlineICS({ ...base, reminderDaysBefore: 0 }), /TRIGGER:-P0D/);
  for (const reminderDaysBefore of [-1, 1.5, '3']) {
    assert.throws(() => buildDeadlineICS({ ...base, reminderDaysBefore }), /Invalid reminderDaysBefore/);
  }
});

test('buildDeadlineICS handles edge years and reminder magnitudes (#297)', () => {
  const base = { uid: 'kenri-123@local', summary: 'Deadline', description: 'ok' };
  // Years below 0100 stay put and are zero-padded to four digits.
  assert.match(buildDeadlineICS({ ...base, dateISO: '0099-01-02' }), /DTSTART;VALUE=DATE:00990102/);
  assert.match(buildDeadlineICS({ ...base, dateISO: '0099-01-02' }), /DTEND;VALUE=DATE:00990103/);
  // Mixed separators are neither contracted form.
  for (const dateISO of ['2026-1031', '202610-31']) {
    assert.throws(() => buildDeadlineICS({ ...base, dateISO }), /Invalid ISO date/);
  }
  // 9999-12-30 still works; 9999-12-31 has no representable DTEND.
  assert.match(buildDeadlineICS({ ...base, dateISO: '9999-12-30' }), /DTEND;VALUE=DATE:99991231/);
  assert.throws(() => buildDeadlineICS({ ...base, dateISO: '9999-12-31' }), /Invalid ISO date/);
  // Huge reminders must not render in exponent notation.
  assert.throws(
    () => buildDeadlineICS({ ...base, dateISO: '2026-10-31', reminderDaysBefore: 1e21 }),
    /Invalid reminderDaysBefore/,
  );
});

test('mapProfileToForm maps declarative form-template fields', () => {
  const tpl = JSON.parse(fs.readFileSync('packages/form-templates/in.example.merit-scholarship.json', 'utf8'));
  const out = mapProfileToForm(tpl, { dob: '2007-01-01', annual_family_income: 500000, enrolled: true }, { decision_digest: 'abc' });
  assert.equal(out.fields.family_annual_income_inr, 500000);
  assert.equal(out.missing.length, 0);
});

const packetDecision = {
  scheme_id: 'in.example.merit-scholarship',
  version: '0.2.0',
  outcome: 'eligible',
  as_of: '2026-06-01',
  decision_digest: 'abc123',
  verify: [
    {
      id: 'enrolment-certificate',
      text_key: 'v.enrolment_certificate',
      source_id: 'notif',
      clause: '5(a)',
      source_url: 'https://example.gov.in/notification',
    },
  ],
};
const packetScheme = {
  names: { en: 'Merit Scholarship' },
  authority: 'Example Education Department',
  benefit_summary: 'Annual scholarship for enrolled students.',
  official_url: 'https://example.gov.in/scheme',
  application_url: 'https://example.gov.in/apply',
};

test('buildPrintablePacketHtml renders a self-contained printable summary (#220)', () => {
  const html = buildPrintablePacketHtml(packetDecision, packetScheme);
  assert.match(html, /^<!DOCTYPE html>/);
  assert.match(html, /@media print/);
  assert.match(html, /<h1>Merit Scholarship<\/h1>/);
  assert.match(html, /Example Education Department/);
  assert.match(html, /href="https:\/\/example\.gov\.in\/scheme"/);
  assert.match(html, /href="https:\/\/example\.gov\.in\/apply"/);
  assert.match(html, /Enrolment certificate/);
  assert.match(html, /Source: notif, Clause 5\(a\)/);
  assert.match(html, /href="https:\/\/example\.gov\.in\/notification"/);
  assert.ok(!/<(script|link|img|iframe)\b/i.test(html) && !/\ssrc\s*=/i.test(html), 'summary must not load external resources');
});

test('buildPrintablePacketHtml escapes scheme and decision metadata (#220)', () => {
  const html = buildPrintablePacketHtml(
    { ...packetDecision, outcome: '<img src=x onerror=alert(1)>' },
    {
      names: { en: 'Scholarship <script>alert(1)</script>' },
      authority: 'Dept " onmouseover="alert(1)',
      benefit_summary: "Fees & books <b>covered</b> 'fully'",
      official_url: 'https://example.gov.in/scheme?a=1&b="2"',
    },
  );
  assert.ok(!html.includes('<script>alert'), 'title injected a script tag');
  assert.ok(!html.includes('<img'), 'outcome injected an img tag');
  assert.ok(!html.includes('onmouseover="alert'), 'authority broke out of an attribute');
  assert.match(html, /Fees &amp; books &lt;b&gt;covered&lt;\/b&gt; &#39;fully&#39;/);
  assert.match(html, /a=1&amp;b=%222%22/);
});

test('buildPrintablePacketHtml drops unsafe URLs instead of linking them (#220)', () => {
  for (const bad of ['javascript:alert(1)', 'data:text/html,<script>1</script>', '//example.gov.in/x', 'not a url', 42, null]) {
    assert.equal(safeHttpUrl(bad), null, `accepted unsafe URL: ${bad}`);
  }
  const html = buildPrintablePacketHtml(packetDecision, {
    ...packetScheme,
    official_url: 'javascript:alert(1)',
    application_url: 'data:text/html,hi',
  });
  assert.ok(!html.includes('javascript:'), 'javascript: URL was rendered');
  assert.ok(!html.includes('data:text/html'), 'data: URL was rendered');
});

test('printable packet HTML contains no personal eligibility answers (#220)', () => {
  const packet = buildPrintablePacket(
    { ...packetDecision, answers: { annual_family_income: 500000 }, profile: { dob: '2007-01-01' } },
    { fields: { family_annual_income_inr: 500000, dob: '2007-01-01' } },
    packetScheme,
  );
  assert.equal(packet.fields.family_annual_income_inr, 500000, 'object form stays backward compatible');
  assert.ok(!packet.html.includes('500000'), 'income answer leaked into the HTML');
  assert.ok(!packet.html.includes('2007-01-01'), 'date of birth leaked into the HTML');
  assert.ok(!packet.html.includes('family_annual_income'), 'form field name leaked into the HTML');
});

test('buildPrintablePacket accepts (decision, scheme) and handles empty checklists (#220)', () => {
  const packet = buildPrintablePacket({ scheme_id: 'in.example', outcome: 'unknown', verify: [] }, packetScheme);
  assert.deepEqual(packet.fields, {});
  assert.match(packet.html, /No documents to verify/);
  assert.ok(!packet.html.includes('undefined'), 'missing fields rendered as undefined');
});

test('buildPrintablePacketHtml rejects a missing decision and escapeHtml is total (#220)', () => {
  assert.throws(() => buildPrintablePacketHtml(null), TypeError);
  assert.throws(() => buildPrintablePacketHtml('nope'), TypeError);
  assert.equal(escapeHtml(null), '');
  assert.equal(escapeHtml(`<a href="x">'&'</a>`), '&lt;a href=&quot;x&quot;&gt;&#39;&amp;&#39;&lt;/a&gt;');
});

test('serializeEligibilityReceipt rejects a private JWK', async () => {
  const keys = await generateReceiptKeyPair();
  const receipt = await signEligibilityReceipt(keys.privateKey, {
    scheme_id: 'sample.scheme', version: '1.0', rulepack_digest: 'a'.repeat(64),
    decision_digest: 'b'.repeat(64), outcome: 'eligible', as_of: '2026-12-19',
  });
  const publicJwk = await globalThis.crypto.subtle.exportKey('jwk', keys.publicKey);
  // Same coordinates plus a private scalar: a private JWK passed by mistake.
  assert.throws(() => serializeEligibilityReceipt(receipt, { ...publicJwk, d: 'c2VjcmV0' }), TypeError);
  assert.ok(JSON.parse(serializeEligibilityReceipt(receipt, publicJwk)).public_key);
});

test('buildDeadlineICS stamps creation time, not the deadline (#262)', () => {
  const base = { uid: 'kenri-123@local', summary: 'Deadline', description: 'ok', dateISO: '2026-10-31' };
  assert.match(buildDeadlineICS({ ...base, dtStamp: '2026-01-02T03:04:05+05:30' }), /\r\nDTSTAMP:20260101T213405Z\r\n/);
  assert.match(buildDeadlineICS({ ...base, dtStamp: new Date(Date.UTC(2026, 0, 2, 3, 4, 5, 678)) }), /\r\nDTSTAMP:20260102T030405Z\r\n/);
  assert.ok(!buildDeadlineICS(base).includes('DTSTAMP:20261031'), 'DTSTAMP was fabricated from the deadline');
  for (const dtStamp of ['nope', NaN, 8.64e15]) {
    assert.throws(() => buildDeadlineICS({ ...base, dtStamp }), /Invalid dtStamp/);
  }
});

test('buildDeadlineICS emits one VALARM per distinct reminder (#262)', () => {
  const base = { uid: 'kenri-123@local', summary: 'Deadline', description: 'ok', dateISO: '2026-10-31' };
  const triggers = (ics) => [...ics.matchAll(/TRIGGER:(\S+)/g)].map((match) => match[1]);
  assert.deepEqual(triggers(buildDeadlineICS({ ...base, reminderDaysBefore: [7, 1, 7] })), ['-P7D', '-P1D']);
  assert.deepEqual(triggers(buildDeadlineICS({ ...base, reminderDaysBefore: [] })), []);
  assert.throws(() => buildDeadlineICS({ ...base, reminderDaysBefore: [7, -1] }), /Invalid reminderDaysBefore/);
});

test('buildDeadlineICS adds an optional http(s) URL and drops anything else (#262)', () => {
  const base = { uid: 'kenri-123@local', summary: 'Deadline', description: 'ok', dateISO: '2026-10-31' };
  assert.match(buildDeadlineICS({ ...base, url: 'https://example.gov/a?b=1,2;c' }), /\r\nURL:https:\/\/example\.gov\/a\?b=1,2;c\r\n/);
  for (const url of [undefined, null, '', 'javascript:alert(1)', 'not a url']) {
    assert.ok(!buildDeadlineICS({ ...base, url }).includes('URL:'), `rendered ${url}`);
  }
  const injected = buildDeadlineICS({ ...base, url: 'https://example.gov/\r\nATTENDEE:mailto:x@example.com' });
  assert.ok(!injected.includes('\r\nATTENDEE'), 'a CRLF in the URL added a property');
});

test('buildPrintablePacketHtml carries a restrictive CSP before any other content (#262)', () => {
  const html = buildPrintablePacketHtml(packetDecision, packetScheme);
  const csp = `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">`;
  assert.ok(html.includes(csp));
  assert.ok(html.indexOf(csp) < html.indexOf('<style>'), 'CSP must precede the styles it governs');
});

test('buildPrintablePacketHtml applies escaped locale labels with English fallback (#262)', () => {
  const html = buildPrintablePacketHtml(
    { ...packetDecision, verify: [{ id: 'dni', label: 'Documento <b>DNI</b>' }] },
    packetScheme,
    { lang: 'ar', dir: 'rtl', labels: { outcome: 'Resultado', checklist: '<i>Lista</i>', note: '  ' } },
  );
  assert.match(html, /<html lang="ar" dir="rtl">/);
  assert.match(html, /<dt>Resultado<\/dt>/);
  assert.match(html, /<h2>&lt;i&gt;Lista&lt;\/i&gt;<\/h2>/);
  assert.match(html, /Documento &lt;b&gt;DNI&lt;\/b&gt;/);
  assert.match(html, /<dt>As of<\/dt>/);
  assert.match(html, /contains no personal eligibility answers/);
  assert.match(buildPrintablePacketHtml(packetDecision, packetScheme), /<html lang="en" dir="ltr">/);
});

test('printable packet localizes scheme names and checklist text keys (#298)', () => {
  const scheme = { ...packetScheme, names: { en: 'Merit Scholarship', ar: 'منحة دراسية', 'ar-EG': 'منحة مصرية' } };
  const decision = {
    ...packetDecision,
    verify: [
      { ...packetDecision.verify[0], label: 'Enrollment certificate' },
      { id: 'proof_of_address', text_key: 'v.proof_of_address', label: 'Proof of address' },
      { id: 'tax_return', text_key: 'v.tax_return' },
      { id: '' },
    ],
  };
  const labels = {
    checklist: 'المستندات',
    'v.enrolment_certificate': 'شهادة التسجيل',
    'v.proof_of_address': ' ',
    documentToVerify: 'مستند مطلوب',
  };
  const html = buildPrintablePacketHtml(decision, scheme, { lang: 'ar-eg', dir: 'rtl', labels });
  assert.match(html, /<html lang="ar-EG" dir="rtl">/);
  assert.match(html, /<h1>منحة مصرية<\/h1>/);
  assert.match(html, /<h2>المستندات<\/h2>/);
  assert.match(html, /شهادة التسجيل/);
  assert.doesNotMatch(html, /Enrollment certificate/);
  assert.match(html, /Proof of address/);
  assert.match(html, /Tax return/);
  assert.match(html, /مستند مطلوب/);
  assert.match(html, /Source: notif, Clause 5\(a\)/);
  assert.match(buildPrintablePacketHtml(decision, scheme, { lang: 'ar-SA' }), /<h1>منحة دراسية<\/h1>/);
  assert.match(buildPrintablePacketHtml(decision, scheme, { lang: 'fr-CA' }), /<h1>Merit Scholarship<\/h1>/);
});

test('locale values and checklist overrides cannot inject markup or personal answers (#298)', () => {
  const labels = Object.assign(Object.create({ note: 'INHERITED_NOTE', 'v.tax_return': 'INHERITED_ITEM' }), {
    checklist: '<script>alert(1)</script>',
    'v.enrolment_certificate': '<img src=x onerror=alert(1)>',
    'v.tax_return': 42,
    unused: 'UNUSED_TRANSLATION',
  });
  const html = buildPrintablePacketHtml(
    {
      ...packetDecision,
      verify: [...packetDecision.verify, { id: 'tax_return', text_key: 'v.tax_return' }],
      answers: { income: 'PRIVATE_ANSWER' },
      profile: { name: 'PRIVATE_PROFILE' },
      fields: { dob: 'PRIVATE_FIELD' },
    },
    { ...packetScheme, names: { en: '<b>Scheme</b>' }, official_url: 'javascript:alert(1)' },
    { lang: 'ar" onload="alert(1)', dir: 'rtl" onload="alert(1)', labels },
  );
  assert.match(html, /<html lang="en" dir="ltr">/);
  assert.match(html, /&lt;b&gt;Scheme&lt;\/b&gt;/);
  assert.match(html, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
  assert.match(html, /&lt;img src=x onerror=alert\(1\)&gt;/);
  assert.match(html, /Tax return/);
  assert.doesNotMatch(html, /PRIVATE_|INHERITED_|UNUSED_TRANSLATION|<script|<img|javascript:|onload="/);
  assert.match(html, /contains no personal eligibility answers/);
  assert.match(html, /dir="auto"/);
  assert.match(html, /rel="noopener noreferrer" dir="ltr"/);
});

test('new shipped form templates map only declared inputs and preserve false and zero (#298)', () => {
  const cases = [
    {
      id: 'uk.universal-credit', profile: { annual_family_income: 0, enrolled: false },
      expected: { annual_family_income_gbp: 0, enrolled: false }, missing: 'annual_family_income',
    },
    {
      id: 'us.federal.snap', profile: { annual_family_income: 0, enrolled: false },
      expected: { annual_family_income_usd: 0, enrolled: false }, missing: 'annual_family_income',
    },
    {
      id: 'ca.federal.dental-care',
      profile: { other_private_coverage: false, no_own_pension_coverage: true, tax_returns_filed: true, income_below_limit: true, tax_residency: true },
      expected: { other_private_coverage: false, no_own_pension_coverage: true, tax_returns_filed: true, income_below_limit: true, tax_residency: true },
      missing: 'tax_returns_filed',
    },
  ];
  for (const { id, profile, expected, missing } of cases) {
    const tpl = JSON.parse(fs.readFileSync(new URL(`../form-templates/${id}.json`, import.meta.url), 'utf8'));
    assert.equal(tpl.scheme_id, id);
    assert.equal(tpl.version, '0.1.0');
    const result = mapProfileToForm(tpl, { ...profile, unrelated: 'PRIVATE_EXTRA' }, { decision_digest: 'synthetic' });
    assert.deepEqual(result.fields, expected);
    assert.deepEqual(result.missing, []);
    const partial = { ...profile };
    delete partial[missing];
    assert.deepEqual(mapProfileToForm(tpl, partial).missing, [missing]);
    const packet = buildPrintablePacket({ scheme_id: id, verify: [] }, result, {});
    for (const field of Object.keys(expected)) assert.ok(!packet.html.includes(field), `${field} leaked into printable HTML`);
    assert.ok(!packet.html.includes('PRIVATE_EXTRA'));
  }
  const dental = JSON.parse(fs.readFileSync(new URL('../form-templates/ca.federal.dental-care.json', import.meta.url), 'utf8'));
  assert.equal(mapProfileToForm(dental, {
    other_private_coverage: false, retired_pension_exception: true,
    tax_returns_filed: true, income_below_limit: true, tax_residency: true,
  }).missing.length, 0);
});

async function makeSignedReceiptJson() {
  const keys = await generateReceiptKeyPair();
  const receipt = await signEligibilityReceipt(keys.privateKey, {
    scheme_id: 'sample.scheme',
    version: '1.0',
    rulepack_digest: 'a'.repeat(64),
    decision_digest: 'b'.repeat(64),
    outcome: 'eligible',
    as_of: '2026-12-19',
  });
  const publicJwk = await globalThis.crypto.subtle.exportKey('jwk', keys.publicKey);
  return serializeEligibilityReceipt(receipt, publicJwk);
}

test('encodeReceiptFragment and decodeReceiptFragment round-trip and reject malformed base64url (#426)', async () => {
  const serialized = await makeSignedReceiptJson();
  const fragment = encodeReceiptFragment(serialized);
  assert.ok(fragment.startsWith('#receipt='));
  const decoded = decodeReceiptFragment(fragment);
  assert.equal(decoded.json, serialized);

  assert.throws(() => decodeReceiptFragment('#receipt=a'), TypeError);
  assert.throws(() => decodeReceiptFragment('#receipt=bad+chars/='), TypeError);
});

test('parseEligibilityReceipt enforces 8192-byte UTF-8 cap (#426)', async () => {
  const serialized = await makeSignedReceiptJson();
  const exact = serialized + ' '.repeat(8192 - Buffer.byteLength(serialized, 'utf8'));
  assert.equal(Buffer.byteLength(exact, 'utf8'), 8192);
  assert.equal(parseEligibilityReceipt(exact).receipt.payload.scheme_id, 'sample.scheme');

  // UTF-16 length <= 8192, UTF-8 byte length > 8192.
  const twoByteOver = 'é'.repeat(4097);
  assert.ok(twoByteOver.length <= 8192 && Buffer.byteLength(twoByteOver, 'utf8') === 8194);
  assert.throws(() => parseEligibilityReceipt(twoByteOver), /too large/);

  const threeByteOver = 'あ'.repeat(2731);
  assert.ok(threeByteOver.length <= 8192 && Buffer.byteLength(threeByteOver, 'utf8') === 8193);
  assert.throws(() => parseEligibilityReceipt(threeByteOver), /too large/);
});

test('decodeReceiptFragment enforces 16384-byte UTF-8 cap (#426)', async () => {
  const serialized = await makeSignedReceiptJson();
  const fragment = encodeReceiptFragment(serialized);
  const padLen = 16384 - Buffer.byteLength(fragment, 'utf8') - '&p='.length;
  const exact = `${fragment}&p=${'x'.repeat(padLen)}`;
  assert.equal(Buffer.byteLength(exact, 'utf8'), 16384);
  assert.equal(decodeReceiptFragment(exact).json, serialized);

  const multiByteOver = `${fragment}&p=${'あ'.repeat(5500)}`;
  assert.ok(multiByteOver.length <= 16384 && Buffer.byteLength(multiByteOver, 'utf8') > 16384);
  assert.throws(() => decodeReceiptFragment(multiByteOver), /too large/);
});
