import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

test('web portal includes landmarks, live regions, visible focus, and reduced motion', () => {
  const layout = fs.readFileSync('apps/web/src/app/layout.tsx', 'utf8');
  const chrome = fs.readFileSync('apps/web/src/app/site-chrome.tsx', 'utf8');
  const page = fs.readFileSync('apps/web/src/app/page.tsx', 'utf8');
  const checker = fs.readFileSync('apps/web/src/app/programs/detail/eligibility-check.tsx', 'utf8');
  const screener = fs.readFileSync('apps/web/src/app/life-event-screener.tsx', 'utf8');
  const home = fs.readFileSync('apps/web/src/app/home-content.tsx', 'utf8');
  const css = fs.readFileSync('apps/web/src/app/globals.css', 'utf8');

  assert.match(layout, /<html\b[^>]*lang=/);
  assert.match(layout, /<html\b[^>]*dir=/);
  assert.match(page, /<main\b/);
  assert.match(chrome, /href="#main"/);
  assert.match(checker, /aria-live="polite"/);
  assert.match(home, /id="screen"/);
  assert.match(home, /aria-labelledby="screen-heading"/);
  assert.match(screener, /aria-live="polite"/);
  assert.match(screener, /aria-pressed=/);
  assert.match(screener, /<select/);
  assert.match(screener, /type="submit"/);
  assert.match(css, /:focus-visible/);
  assert.match(css, /prefers-reduced-motion:\s*reduce/);
});

test('workspace editorial summary uses accessible headings, labels, and table semantics', () => {
  const workspace = fs.readFileSync('apps/web/src/app/workspace/workspace.tsx', 'utf8');

  assert.match(workspace, /aria-labelledby="workspace-summary-heading"/);
  assert.match(workspace, /<h2 id="workspace-summary-heading">/);
  assert.match(workspace, /<dl className="workspace-summary-metrics">/);
  assert.match(workspace, /aria-labelledby="coverage-region-heading"/);
  assert.match(workspace, /aria-labelledby="coverage-category-heading"/);
  assert.match(workspace, /aria-labelledby="freshness-review-heading"/);
  assert.match(workspace, /<th scope="col">/);
});
