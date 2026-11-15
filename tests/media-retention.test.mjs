import test from 'node:test';
import assert from 'node:assert/strict';
import {cleanupPlan,retentionDays} from '../lib/media-retention.mts';

const now=Date.UTC(2026,10,15);
const old=now-4*86400000;
const item=(name,keep)=>({key:'user/outputs/job-123/'+name,kind:'video',keep});
const row=(changes={})=>({
  id:'job-123',userId:'user',status:'complete',createdAt:old,updatedAt:old,
  media:JSON.stringify([item('0.mp4',false),item('1.mp4',true)]),...changes,
});

test('default retention and bounds',()=>{
  assert.equal(retentionDays(undefined),3);
  assert.equal(retentionDays('7'),7);
  assert.equal(retentionDays('0'),3);
  assert.equal(retentionDays('200'),3);
  assert.equal(retentionDays('2.5'),3);
});
test('removes only stale non-kept outputs',()=>{
  assert.deepEqual(cleanupPlan(row(),now,3),{
    keys:['user/outputs/job-123/0.mp4'],remaining:[item('1.mp4',true)]
  });
});
test('does not delete recent, active, changed or kept outputs',()=>{
  assert.equal(cleanupPlan(row({createdAt:now-1000}),now,3),null);
  assert.equal(cleanupPlan(row({updatedAt:now-1000}),now,3),null);
  assert.equal(cleanupPlan(row({status:'running'}),now,3),null);
  assert.equal(cleanupPlan(row({media:JSON.stringify([item('0.mp4',true)])}),now,3),null);
});
test('rejects malformed and unsafe keys without partially deleting',()=>{
  assert.equal(cleanupPlan(row({media:'not json'}),now,3),null);
  assert.equal(cleanupPlan(row({media:JSON.stringify([item('0.mp4',false),{key:'other/outputs/x/0.mp4'}])}),now,3),null);
  assert.equal(cleanupPlan(row({media:JSON.stringify([{key:'user/outputs/job-123/../../model.safetensors'}])}),now,3),null);
});
