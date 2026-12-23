import test from 'node:test';
import assert from 'node:assert/strict';
import { buildChecklist } from './checklist.mjs';
import { buildDeadlineICS } from './ics.mjs';
import { mapProfileToForm } from './form_fill.mjs';
import { buildPrintablePacket, buildPrintablePacketHtml, escapeHtml, safeHttpUrl } from './pdf_export.mjs';
import fs from 'node:fs';
import { serializeEligibilityReceipt } from './eligibility_receipt.mjs';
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
