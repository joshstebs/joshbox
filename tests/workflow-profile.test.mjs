import test from 'node:test';
import assert from 'node:assert/strict';
import { workflowProfile, workflowSetupHint } from '../public/video-presets.js';

test('default catalog entry inherits its GPU controls and fixed settings', () => {
  const live = {
    profiles: { wan22_14b: { quality: { ready: true, controls: ['frames', 'width'], fixed: { fps: 16 } } } },
    workflows: [{ id: 'default', model: 'wan22_14b', mode: 'quality', ready: true, loras: [] }],
  };
  const resolved = workflowProfile(live, 'wan22_14b', 'quality');
  assert.deepEqual(resolved.controls, ['frames', 'width']);
  assert.equal(resolved.fixed.fps, 16);
  assert.equal(resolved.ready, true);
});

test('named workflows retain their own readiness and actionable missing items', () => {
  const named = { id: 'cinema', model: 'wan22_14b', mode: 'quality', ready: false,
    missing: ['Node: Resize', 'Model file: cinema.safetensors', 'Input: Sampler.steps', 'Node: Encoder'] };
  const live = {
    profiles: { wan22_14b: { quality: { ready: true, controls: ['frames'] } } },
    workflows: [named],
  };
  assert.equal(workflowProfile(live, 'wan22_14b', 'quality', 'cinema'), named);
  assert.equal(workflowProfile(live, 'wan22_14b', 'fast', 'cinema'), undefined);
  assert.equal(workflowSetupHint(named), 'Node: Resize · Model file: cinema.safetensors · Input: Sampler.steps · +1 more');
});
