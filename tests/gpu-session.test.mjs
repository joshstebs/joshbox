import test from 'node:test';
import assert from 'node:assert/strict';
import { regionForZone, idleCostUsd, runtimeCapFromDescribe, natRemovable } from '../scripts/gpu-session.mjs';

test('region derives from a zone', () => {
  assert.equal(regionForZone('northamerica-northeast2-a'), 'northamerica-northeast2');
  assert.equal(regionForZone('us-central1-a'), 'us-central1');
  assert.throws(() => regionForZone('not-a-zone'));
});

test('idle cost separates disk from NAT', () => {
  const withNat = idleCostUsd({ diskGb: 200, natPresent: true });
  const withoutNat = idleCostUsd({ diskGb: 200, natPresent: false });
  assert.equal(withoutNat.disk, 22);
  assert.equal(withoutNat.nat, 0);
  assert.equal(withNat.total, 53.68);
  // Removing NAT is the whole point: it must dominate the saving.
  assert.ok(withNat.total - withoutNat.total > 30);
});

test('gpu:up requires a recurring Compute Engine STOP cap', () => {
  assert.deepEqual(runtimeCapFromDescribe('STOP\t5400'), { configured: true, action: 'STOP', minutes: 90 });
  // gcloud omits an unset deadline, so only the action comes back.
  assert.deepEqual(runtimeCapFromDescribe('STOP'), { configured: false, action: 'STOP', minutes: null });
  assert.equal(runtimeCapFromDescribe('DELETE\t5400').configured, false);
  assert.equal(runtimeCapFromDescribe('').configured, false);
  assert.equal(runtimeCapFromDescribe('STOP\tabc').configured, false);
  // The API's minimum duration is 30 s.
  assert.equal(runtimeCapFromDescribe('STOP\t30').configured, true);
  assert.equal(runtimeCapFromDescribe('STOP\t29').configured, false);
});

test('gpu:down removes NAT only for a confirmed TERMINATED, unused NAT', () => {
  assert.equal(natRemovable('TERMINATED', []), true);
  for (const status of ['RUNNING', 'STOPPING', 'STAGING', 'SUSPENDED', 'MISSING', 'unknown']) {
    assert.equal(natRemovable(status, []), false, status);
  }
  // Another live VM in the region keeps the NAT.
  assert.equal(natRemovable('TERMINATED', ['other-vm']), false);
  // An unreadable listing must not read as "nothing else is running".
  assert.equal(natRemovable('TERMINATED', null), false);
});
