import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

test('next.config.ts enforces static export (ADR-0001)', () => {
  const cfg = fs.readFileSync('apps/web/next.config.ts', 'utf8');
  assert.match(cfg, /output:\s*["']export["']/);
});

test('layout.tsx enforces strict CSP with connect-src self', () => {
  const layout = fs.readFileSync('apps/web/src/app/layout.tsx', 'utf8');
  assert.match(layout, /Content-Security-Policy/);
  assert.match(layout, /connect-src 'self'/);
  assert.match(layout, /default-src 'self'/);
});

test('web portal fetches only same-origin assets and never posts form data', () => {
  const walk = (dir) => {
    let out = [];
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      out = out.concat(e.isDirectory() ? walk(p) : [p]);
    }
    return out;
  };
  for (const file of walk('apps/web/src')) {
    const src = fs.readFileSync(file, 'utf8');
    assert.doesNotMatch(src, /(?:fetch\s*\(\s*|<script\b[^>]*src=)["'`]https?:\/\//i, file);
  }
  const page = fs.readFileSync('apps/web/src/app/programs/detail/eligibility-check.tsx', 'utf8');
  assert.match(page, /event.preventDefault\(\)/);
  assert.doesNotMatch(page, /indexedDB|localStorage|sessionStorage|sendBeacon/);
});

test('vault save, unlock and clear code contains no network calls', () => {
  for (const file of [
    'apps/web/src/app/programs/detail/vault-panel.tsx',
    'apps/web/src/lib/vault-idb.ts',
    'packages/consent/vault.mjs',
    'packages/consent/encoding.mjs',
  ]) {
    const src = fs.readFileSync(file, 'utf8');
    assert.doesNotMatch(src, /\b(?:fetch|XMLHttpRequest|WebSocket|EventSource|sendBeacon)\b/, file);
  }
});


test('life-event screener keeps answers in-tab and does not persist or post them', () => {
  const ui = fs.readFileSync('apps/web/src/app/life-event-screener.tsx', 'utf8');
  const lib = fs.readFileSync('apps/web/src/lib/life-event-screener.ts', 'utf8');
  assert.match(ui, /event\.preventDefault\(\)/);
  assert.match(ui, /screenProgramsLocally/);
  assert.match(ui, /screenWithWasm/);
  assert.doesNotMatch(ui, /indexedDB|localStorage|sessionStorage|sendBeacon/);
  const submitHandler = ui.slice(ui.indexOf('function submit'), ui.indexOf('function clearProfile'));
  assert.match(submitHandler, /event\.preventDefault\(\)/);
  assert.match(submitHandler, /screenProgramsLocally/);
  assert.doesNotMatch(submitHandler, /\bfetch\s*\(/);
  assert.doesNotMatch(lib, /\bfetch\s*\(/);
});

test('eligibility receipt UI makes no network requests and signs only decision metadata', () => {
  const ui = fs.readFileSync('apps/web/src/app/programs/detail/eligibility-receipt-panel.tsx', 'utf8');
  const consent = fs.readFileSync('packages/consent/receipts.mjs', 'utf8');
  const sharing = fs.readFileSync('packages/consent/sharing.mjs', 'utf8');
  const packet = fs.readFileSync('packages/packet/eligibility_receipt.mjs', 'utf8');
  for (const [name, source] of [['receipt UI', ui], ['consent receipts', consent], ['consent sharing', sharing], ['receipt export', packet]]) {
    assert.doesNotMatch(source, /\b(?:fetch|XMLHttpRequest|WebSocket|EventSource|sendBeacon)\s*\(/, name);
  }
  assert.match(consent, /ELIGIBILITY_RECEIPT_FIELDS\.map/);
  assert.doesNotMatch(ui, /new FormData|localStorage|indexedDB|sessionStorage/);
  assert.doesNotMatch(sharing, /localStorage|indexedDB|sessionStorage/);
  assert.match(ui, /Verify receipt/);
  assert.match(ui, /Export answer-free receipt/);
  assert.match(ui, /Encrypt receipt for caseworker/);
});
