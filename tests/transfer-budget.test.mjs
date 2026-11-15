import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';

const source = path => readFileSync(new URL('../'+path, import.meta.url), 'utf8');

// Source-level guardrails supplement (not replace) end-to-end CDN tests.
test('media route redirects to signed private bytes after owner lookup',()=>{
  const route=source('app/api/media/[id]/[index]/route.ts');
  assert.match(route,/await owner\(\)/);
  assert.match(route,/eq\(jobs\.userId,userId\)/);
  assert.match(route,/signedPrivateMediaUrl/);
  assert.match(route,/status:302/);
  assert.doesNotMatch(route,/new Response\(object\.body/);
});
test('gallery avoids eager media URLs and limits initial list',()=>{
  const studio=source('public/studio-client.js');
  assert.match(studio,/gallery-poster/);
  assert.match(studio,/state\.bandwidthSaver/);
  assert.doesNotMatch(studio,/preview\.src='\/api\/media/);
  const api=source('app/api/studio/route.ts');
  assert.match(api,/const limit=24/);
});
test('retention is disabled unless explicitly enabled',()=>{
  const cron=source('app/api/maintenance/media-cleanup/route.ts');
  assert.match(cron,/JOSHBOX_MEDIA_CLEANUP_ENABLED !== 'true'/);
  assert.match(cron,/process\.env\.CRON_SECRET/);
  const route=source('app/api/preserve/[id]/route.ts');
  assert.match(route,/owner\(request\)/);
});
test('direct GPU archive is opted in and does not bypass Blob HEAD verification',()=>{
  const route=source('app/api/video/jobs/[id]/route.ts');
  assert.match(route,/JOSHBOX_DIRECT_GPU_ARCHIVE==='true'/);
  assert.match(route,/privateObjectSize\(key\)/);
  assert.match(route,/storePrivate\(key,response\.body/);
});
