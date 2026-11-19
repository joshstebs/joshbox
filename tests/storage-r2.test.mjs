import assert from 'node:assert/strict';
import test from 'node:test';
import {MediaBudgetUnavailable} from '../lib/media-budget.mts';
import {readMeteredMedia, writeMeteredMedia} from '../lib/storage-r2.mts';

const key = 'owner/outputs/sample.mp4';

function store(permitted = true) {
  const calls = [];
  const bytes = new Uint8Array([1, 2, 3, 4, 5]);
  const meta = {size: bytes.length, httpMetadata: {contentType: 'video/mp4'}};
  const bindings = {
    budget: {prepare() {
      return {bind(...args) {
        calls.push(['reserve', ...args]);
        return {async first() { return permitted ? {id: 1} : null; }};
      }};
    }},
    bucket: {
      async put(key, body, options) { calls.push(['put', key, body.byteLength, options.storageClass]); },
      async head(key) { calls.push(['head', key]); return meta; },
      async get(key, options) {
        calls.push(['get', key, options?.range]);
        const range = options?.range;
        const body = range ? bytes.slice(range.offset, range.offset + range.length) : bytes;
        return {...meta, body};
      },
    },
  };
  return {calls, bindings, bytes};
}

test('R2 does not receive operations that D1 denies', async () => {
  const {calls, bindings, bytes} = store(false);
  await assert.rejects(writeMeteredMedia(bindings, key, bytes.buffer, 'video/mp4', bytes.length), MediaBudgetUnavailable);
  await assert.rejects(readMeteredMedia(bindings, key, 'bytes=1-2'), MediaBudgetUnavailable);
  assert.deepEqual(calls, [['reserve', 5, 1, 0, key], ['reserve', 0, 0, 2, null]]);
});

test('R2 writes use Standard storage and only proceed after reservation', async () => {
  const {calls, bindings, bytes} = store();
  await assert.rejects(writeMeteredMedia(bindings, key, bytes.buffer, 'video/mp4', 96 * 1024 ** 2 + 1), RangeError);
  assert.deepEqual(calls, []);
  await writeMeteredMedia(bindings, key, bytes.buffer, 'video/mp4', bytes.length);
  assert.deepEqual(calls, [['reserve', 5, 1, 0, key], ['put', key, 5, 'Standard']]);
});

test('a ranged read reserves both operations and returns the exact bytes', async () => {
  const {calls, bindings} = store();
  const response = await readMeteredMedia(bindings, key, 'bytes=1-2');
  assert.equal(response.status, 206);
  assert.equal(response.headers.get('content-range'), 'bytes 1-2/5');
  assert.deepEqual([...new Uint8Array(await response.arrayBuffer())], [2, 3]);
  assert.deepEqual(calls, [['reserve', 0, 0, 2, null], ['head', key], ['get', key, {offset: 1, length: 2}]]);
});

test('invalid ranges skip reads and unsatisfiable ranges skip the object body', async () => {
  const {calls, bindings} = store();
  assert.equal((await readMeteredMedia(bindings, key, 'bytes=1-2,4-5')).status, 416);
  assert.deepEqual(calls, []);
  const response = await readMeteredMedia(bindings, key, 'bytes=5-');
  assert.equal(response.status, 416);
  assert.equal(response.headers.get('content-range'), 'bytes */5');
  assert.deepEqual(calls, [['reserve', 0, 0, 2, null], ['head', key]]);
});
