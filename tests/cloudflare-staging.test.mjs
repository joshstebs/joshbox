import assert from 'node:assert/strict';
import test from 'node:test';
import {AUTH_ONLY_PAGES, stagingApiResponse} from '../build/cloudflare-staging.mts';

test('the auth-only Worker forwards only page routes to the app', () => {
  assert.deepEqual([...AUTH_ONLY_PAGES], ['/', '/signin-with-chatgpt', '/signout-with-chatgpt']);
  for (const path of ['/api/studio', '/api/instances', '/api/video/jobs/abc', '/api/media/abc/0', '/%61pi/generate']) {
    assert.equal(AUTH_ONLY_PAGES.has(path), false);
  }
});

test('the auth-only Worker denies forged tokens and reports disabled services to the owner', async () => {
  const unsigned = stagingApiResponse(false);
  assert.equal(unsigned.status, 401);
  const owner = stagingApiResponse(true);
  assert.equal(owner.status, 503);
  assert.equal(owner.headers.get('cache-control'), 'private, no-store');
  assert.match((await owner.json()).error, /disabled in this staging build/);
});
