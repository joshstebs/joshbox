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

test('saved videos wait for a play action before receiving a media URL', () => {
  const client = readFileSync(file('public/studio-client.js'), 'utf8');
  assert.match(html, /<video id="videoPlayer"[^>]*preload="none"[^>]*>/);
  assert.doesNotMatch(html, /<video id="videoPlayer"[^>]*\b(?:src|loop)=/);

  const mount = client.slice(client.indexOf('function mountVideo('), client.indexOf("$('playVideo').onclick"));
  assert.match(mount, /removeAttribute\('src'\)/);
  assert.doesNotMatch(mount, /\.src\s*=/);
  assert.match(client, /\$\('playVideo'\)\.onclick=\(\)=>\{[\s\S]*?playSavedVideo\(player,savedMediaUrl\(job,index\)\)/);
  assert.match(client, /play\.onclick=\(\)=>\{[\s\S]*?createElement\('video'\)[\s\S]*?playSavedVideo\(player,url\)/);
  assert.doesNotMatch(client, /\.preload\s*=\s*['"]metadata/);
});

import {canPoll,MAX_AUTOMATIC_POLLS} from '../public/job-state.js';
test('automatic polling is bounded and pauses in hidden tabs',()=>{
  assert.equal(MAX_AUTOMATIC_POLLS,240);
  assert.equal(canPoll(0,false),true);
  assert.equal(canPoll(0,true),false);
  assert.equal(canPoll(239,false),true);
  assert.equal(canPoll(240,false),false);
  const client=readFileSync(file('public/studio-client.js'),'utf8');
  assert.match(client,/canPoll\(state\.pollCount,document\.hidden\)/);
  assert.match(client,/state\.pollCount\+=1/);
  assert.match(client,/if\(document\.hidden\)\{clearTimeout\(state\.pollTimer\);state\.pollGeneration\+\+/);
});
