import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync, statSync} from 'node:fs';
import {fileURLToPath} from 'node:url';

const file = (path) => fileURLToPath(new URL('../' + path, import.meta.url));
const html = readFileSync(file('public/studio.html'), 'utf8');

test('the studio never depends on a third-party stylesheet or script CDN', () => {
  assert.equal(html.includes('cdn.jsdelivr.net'), false);
  assert.equal(html.includes('unpkg.com'), false);
  assert.equal(html.includes('cdnjs'), false);
});

test('the studio links the committed compiled utilities', () => {
  assert.ok(html.includes('/studio-tailwind.css'));
  assert.ok(statSync(file('public/studio-tailwind.css')).size > 10_000);
});

test('the viewport opts into keyboard-aware resizing and safe areas', () => {
  assert.ok(html.includes('viewport-fit=cover'));
  assert.ok(html.includes('interactive-widget=resizes-content'));
});

test('the render monitor exposes a non-destructive release control', () => {
  assert.ok(html.includes('id="abandon"'));
  assert.ok(html.includes('Stop monitoring'));
});
