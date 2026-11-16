import test from 'node:test';
import assert from 'node:assert/strict';
import {estimateLightUse} from '../scripts/estimate-joshbox-hosting.mjs';

const model=(gb,workersPlan='free')=>estimateLightUse({averageStoredGbMonth:gb,workersPlan});
test('storage 10GB free included and free Workers base',()=>{
  assert.equal(model(0).estimatedMonthlyUsd,0);
  assert.equal(model(10).estimatedMonthlyUsd,0);
});
test('R2 scenario 20GB average storage costs $0.15 plus potential other services',()=>{
  assert.equal(model(20).storageUsd,0.15);
  assert.equal(model(20).estimatedMonthlyUsd,0.15);
  assert.equal(model(20,'paid').estimatedMonthlyUsd,5.15);
});
test('R2 scenario 50GB and 100GB',()=>{
  assert.equal(model(50).storageUsd,0.6);
  assert.equal(model(100).storageUsd,1.35);
});
test('an extra fraction of GB rounds conservatively',()=>{
  assert.equal(model(10.1).storageUsd,0.015);
});
test('operations over free amounts estimated in whole-million units',()=>{
  const r=estimateLightUse({averageStoredGbMonth:10,r2ClassAOps:1_000_001,r2ClassBOps:10_000_001});
  assert.equal(r.operationsUsd,4.86);
});
test('rejects negative storage, invalid plan, fractional operations',()=>{
  assert.throws(()=>model(-2));
  assert.throws(()=>model(2,'enterprise'));
  assert.throws(()=>estimateLightUse({averageStoredGbMonth:2,r2ClassAOps:0.25}));
});
