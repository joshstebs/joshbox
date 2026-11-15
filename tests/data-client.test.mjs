import test from 'node:test';
import assert from 'node:assert/strict';
import {shapeDataServiceRows} from '../lib/data-client.mts';

test('D1 get returns undefined when no row exists',()=>{
  assert.equal(shapeDataServiceRows('get',[]),undefined);
});

test('D1 get returns the first row when found',()=>{
  const row=['job-id','owner','video','proxy:gcp:job-id'];
  assert.deepEqual(shapeDataServiceRows('get',[row]),row);
});

test('D1 all preserves the row collection',()=>{
  const rows=[['one'],['two']];
  assert.deepEqual(shapeDataServiceRows('all',rows),rows);
});

test('D1 run preserves the result collection',()=>{
  const rows=[];
  assert.deepEqual(shapeDataServiceRows('run',rows),rows);
});
