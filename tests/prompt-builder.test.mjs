import test from 'node:test';
import assert from 'node:assert/strict';
import {buildVideoPrompt,formatH3Prompt} from '../public/prompt-builder.js';

test('builder requires subject and action and preserves opt-in flow',()=>{
  assert.equal(buildVideoPrompt({subject:'A person'}),'');
  assert.equal(buildVideoPrompt({action:'walks'}),'');
  assert.equal(buildVideoPrompt({subject:' A person ',action:'walks',camera:'The camera pans'}),'A person walks. The camera pans.');
});
test('builder composes detailed scenes without empty clauses',()=>{
  const prompt=buildVideoPrompt({subject:'A dancer.',action:'spins gracefully.',setting:'on a rooftop',lighting:'Warm golden-hour light',details:'Wind moves the fabric.'});
  assert.equal(prompt,'A dancer spins gracefully. The scene takes place on a rooftop. Warm golden-hour light. Wind moves the fabric.');
});
test('H3 formatting preserves dialogue, ambient sound and score as distinct editable fields',()=>{
  const scene='[Shot 1] The speaker says “Hello.”\n[Shot 2] The camera holds.';
  const output=formatH3Prompt(scene,'Rain on glass','');
  assert.ok(output.startsWith('integrated_multimodal_description: '+scene));
  assert.ok(output.includes('overall_soundscape: Rain on glass'));
  assert.ok(output.endsWith('non_diegetic_music: N/A'));
  assert.equal(formatH3Prompt(output),output);
  assert.match(buildVideoPrompt({subject:'A person',action:'smiles',continuity:true,format:'h3'}),/continuous take/);
});
test('builder trims and caps long input to video prompt limit',()=>{
  assert.ok(buildVideoPrompt({subject:'A person',action:'walks',details:'detail '.repeat(1000)}).length<=3000);
});
