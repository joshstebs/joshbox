import test from 'node:test';
import assert from 'node:assert/strict';
import {existsSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {presets,dimensionsFor,stepsForMode} from '../public/video-presets.js';

const workflows = fileURLToPath(new URL('../workflows/', import.meta.url));
const fileFor = {minimax_h3: 'minimax-h3', wan22_14b: 'wan22-14b', wan22_5b: 'wan22-5b', ltx13b: 'ltx13b', hunyuan15: 'hunyuan15'};

test('LTX 13B has a distinct profile and fixed distilled schedule',()=>{
  const p=presets.find(p=>p.model==='ltx13b');
  assert.equal(p.mode,'fast');assert.equal(stepsForMode(p,'fast'),8);
  assert.equal((p.frames-1)%8,0);
});

test('phantom LTX 2.3 preset stays removed until a workflow and pack ship',()=>{
  // ltx23 was accepted by the API but had no workflow, catalogue entry or
  // installable model pack, so every request failed with a 503 after validation.
  assert.equal(presets.some(p=>p.model==='ltx23'),false);
});

test('every shipped preset has a workflow for the mode it advertises',()=>{
  for (const preset of presets) {
    const base = fileFor[preset.model];
    assert.ok(base, 'unknown model in a preset: ' + preset.model);
    const file = base + '-' + preset.mode + '.json';
    assert.ok(existsSync(workflows + file), 'missing workflow for ' + preset.model + '/' + preset.mode + ': ' + file);
  }
});

test('Hunyuan CFG distillation keeps the required fifty steps and native 720p',()=>{
  const p=presets.find(p=>p.model==='hunyuan15');
  assert.equal(stepsForMode(p,'quality'),50);
  assert.deepEqual(dimensionsFor(p.model,'landscape'),[1280,720]);
  assert.equal((p.frames-1)%4,0);
});
test('Wan modes keep their own canvases and denoising scales',()=>{
  const a=presets.find(p=>p.model==='wan22_14b');
  const b=presets.find(p=>p.model==='wan22_5b');
  assert.deepEqual(dimensionsFor(a.model,'landscape','quality'),[1280,720]);
  assert.deepEqual(a.profiles.quality.stepRange,[20,30,2]);
  assert.equal(stepsForMode(a,'quality'),30);
  assert.equal(stepsForMode(a,'fast'),4);
  assert.deepEqual(dimensionsFor(b.model,'landscape'),[1280,704]);
  assert.equal(b.frames,121);
});
test('H3 quality and turbo use the matching native audio/frame profile',()=>{
  const p=presets.find(p=>p.model==='minimax_h3');
  assert.equal(p.fps,24);assert.equal((p.frames-5)%17,0);
  assert.equal(stepsForMode(p,'quality'),20);assert.equal(stepsForMode(p,'fast'),8);
  assert.deepEqual(dimensionsFor(p.model,'portrait'),[768,1344]);
  assert.deepEqual(dimensionsFor(p.model,'landscape','fast'),[960,544]);
});
