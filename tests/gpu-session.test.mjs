import test from 'node:test';
import assert from 'node:assert/strict';
import { regionForZone, idleCostUsd } from '../scripts/gpu-session.mjs';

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
