import test from 'node:test';
import assert from 'node:assert/strict';
import { decidePriorJob, STALE_JOB_MS } from '../lib/job-state.mts';
import { videoJobRemoteId, remoteProvider } from '../lib/video-provider.mts';

const id = '6aab2a89-0bb0-4bbb-b222-889900aaccdd';
const now = 1_700_000_000_000;
const gcp = videoJobRemoteId('gcp', id);
const vast = videoJobRemoteId('vast', id);
const fresh = { updatedAt: now - 60_000 };
const expired = { updatedAt: now - STALE_JOB_MS - 1 };

test('no row with this request id is a clean submit', () => {
  assert.equal(decidePriorJob(null, gcp, now), 'none');
  assert.equal(decidePriorJob(undefined, gcp, now), 'none');
});

test('a saved job is returned even when the provider changed', () => {
  assert.equal(decidePriorJob({ status: 'complete', remoteId: gcp, ...fresh }, vast, now), 'complete');
  assert.equal(decidePriorJob({ status: 'complete', remoteId: gcp, ...expired }, gcp, now), 'complete');
});

test('the same provider keeps the existing resume/failed/expired behaviour', () => {
  assert.equal(decidePriorJob({ status: 'running', remoteId: gcp, ...fresh }, gcp, now), 'resume');
  assert.equal(decidePriorJob({ status: 'uncertain', remoteId: gcp, ...fresh }, gcp, now), 'resume');
  assert.equal(decidePriorJob({ status: 'failed', remoteId: gcp, ...fresh }, gcp, now), 'conflict-failed');
  assert.equal(decidePriorJob({ status: 'running', remoteId: gcp, ...expired }, gcp, now), 'expired');
});

test('switching providers reclaims a failed or expired attempt instead of 409 "another job"', () => {
  assert.equal(decidePriorJob({ status: 'failed', remoteId: gcp, ...fresh }, vast, now), 'reclaim');
  assert.equal(decidePriorJob({ status: 'uncertain', remoteId: gcp, ...expired }, vast, now), 'reclaim');
  assert.equal(decidePriorJob({ status: 'running', remoteId: gcp, ...expired }, vast, now), 'reclaim');
});

test('a live render on another GPU still protects the one-active-job slot', () => {
  for (const status of ['submitting', 'queued', 'running', 'archiving', 'saving', 'uncertain']) {
    if (status === 'uncertain') continue;
    assert.equal(decidePriorJob({ status, remoteId: gcp, ...fresh }, vast, now), 'conflict-provider', status);
  }
  // Uncertain is active, but only until its expiry window closes.
  assert.equal(decidePriorJob({ status: 'uncertain', remoteId: gcp, updatedAt: now - 1000 }, vast, now), 'conflict-provider');
});

test('a non-proxy or legacy row is never hijacked by a provider switch', () => {
  assert.equal(decidePriorJob({ status: 'running', remoteId: null, ...fresh }, vast, now), 'conflict-other');
  assert.equal(decidePriorJob({ status: 'failed', updatedAt: now }, gcp, now), 'conflict-other');
});

test('remote provider parsing is exact and never guesses', () => {
  assert.equal(remoteProvider(gcp), 'gcp');
  assert.equal(remoteProvider(vast), 'vast');
  assert.equal(remoteProvider('proxy:' + id), 'default');
  assert.equal(remoteProvider('proxy:other:' + id), null);
  assert.equal(remoteProvider('direct-prompt-id'), null);
  assert.equal(remoteProvider(null), null);
  assert.equal(remoteProvider(undefined), null);
});
