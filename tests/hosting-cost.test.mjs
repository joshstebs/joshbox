import test from 'node:test';
import assert from 'node:assert/strict';
import {estimateLightUse,estimateTemporaryVideos} from '../scripts/estimate-joshbox-hosting.mjs';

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

test('three-day video retention keeps ordinary low-res use under the 10GB standard tier',()=>{
  const tenPerDay=estimateTemporaryVideos({videosPerDay:10,mbPerVideo:10});
  assert.equal(tenPerDay.liveVideos,30);
  assert.equal(tenPerDay.gbAtExpiry,0.3);
  assert.equal(tenPerDay.gbWithCleanupBuffer,0.4);
  assert.equal(tenPerDay.fitsR2FreeStorage,true);
  const hundredPerDay=estimateTemporaryVideos({videosPerDay:100,mbPerVideo:10});
  assert.equal(hundredPerDay.gbAtExpiry,3);
  assert.equal(hundredPerDay.gbWithCleanupBuffer,4);
});
test('retention estimate handles smaller 5MB clips and rejects invalid input',()=>{
  assert.equal(estimateTemporaryVideos({videosPerDay:10,mbPerVideo:5}).gbAtExpiry,0.15);
  assert.throws(()=>estimateTemporaryVideos({videosPerDay:-1}));
  assert.throws(()=>estimateTemporaryVideos({videosPerDay:2.2}));
  assert.throws(()=>estimateTemporaryVideos({videosPerDay:1,retentionHours:0}));
});
