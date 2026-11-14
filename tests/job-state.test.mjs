import test from 'node:test';
import assert from 'node:assert/strict';
import {
  statusFromRemote, isTerminal, isExpired, isBlockingJobStatus,
  jobProvider, blocksProvider,
  pollDelay, MAX_POLL_FAILURES, STALE_JOB_MS, STOP_GUARD_MS,
  ARCHIVE_BUDGET_MS, FUNCTION_CEILING_MS,
} from '../lib/job-state.mts';
import { pollDelay as clientPollDelay, MAX_POLL_FAILURES as clientMaxFailures } from '../public/job-state.js';

test('wrapper statuses map onto the studio state machine', () => {
  assert.equal(statusFromRemote('saving'), 'archiving');
  assert.equal(statusFromRemote('uncertain'), 'uncertain');
  assert.equal(statusFromRemote('failed'), 'failed');
  assert.equal(statusFromRemote('complete'), 'complete');
  assert.equal(statusFromRemote('queued'), 'queued');
  assert.equal(statusFromRemote('submitting'), 'submitting');
  assert.equal(statusFromRemote('running'), 'running');
  assert.equal(statusFromRemote(undefined), 'running');
});

test('terminal statuses are terminal', () => {
  assert.equal(isTerminal('complete'), true);
  assert.equal(isTerminal('failed'), true);
  assert.equal(isTerminal('uncertain'), false);
  assert.equal(isTerminal('queued'), false);
});

test('only unfinished, stale jobs expire', () => {
  const now = 1_000_000_000_000;
  assert.equal(isExpired('running', now - 1000, now), false);
  assert.equal(isExpired('running', now - STALE_JOB_MS - 1, now), true);
  // A terminal job never "expires" into another status.
  assert.equal(isExpired('complete', now - STALE_JOB_MS * 2, now), false);
  assert.equal(isExpired('failed', 0, now), false);
  // A missing timestamp must not wedge the account forever.
  assert.equal(isExpired('uncertain', 0, now), true);
});

test('a wedged job stops blocking GPU shutdown', () => {
  const now = 1_000_000_000_000;
  assert.equal(isBlockingJobStatus('running', now - 1000, now), true);
  assert.equal(isBlockingJobStatus('uncertain', now - 1000, now), true);
  // Older than the guard window: stop must be allowed, because stop ends billing.
  assert.equal(isBlockingJobStatus('uncertain', now - STOP_GUARD_MS - 1, now), false);
  assert.equal(isBlockingJobStatus('archiving', now - STOP_GUARD_MS - 1, now), false);
  assert.equal(isBlockingJobStatus('complete', now, now), false);
  assert.equal(isBlockingJobStatus('failed', now, now), false);
  // A corrupt timestamp must never block the control that stops the bill.
  assert.equal(isBlockingJobStatus('running', 0, now), false);
});

test('the archive budget fits inside the shortest function ceiling', () => {
  // Vercel Hobby caps a function at 60 s regardless of an exported maxDuration.
  // If this ever fails, the archive copy can be killed mid-transfer.
  assert.ok(ARCHIVE_BUDGET_MS < FUNCTION_CEILING_MS);
  assert.ok(FUNCTION_CEILING_MS - ARCHIVE_BUDGET_MS >= 10_000, 'leave room to record the retry state');
});

test('the two-hour guard blocks recent work and releases stale work', () => {
  const now = 1_700_000_000_000;
  const at = (minutes) => now - minutes * 60_000;
  assert.equal(isBlockingJobStatus('running', at(5), now), true);
  assert.equal(isBlockingJobStatus('archiving', at(60), now), true);
  assert.equal(isBlockingJobStatus('uncertain', at(119), now), true);
  assert.equal(isBlockingJobStatus('uncertain', at(121), now), false);
  assert.equal(isBlockingJobStatus('submitting', at(121), now), false);
});

test('only work on that provider can hold its instance open', () => {
  assert.equal(jobProvider('proxy:gcp:abc'), 'gcp');
  assert.equal(jobProvider('proxy:vast:abc'), 'vast');
  assert.equal(jobProvider('proxy:abc'), 'default');
  assert.equal(jobProvider('prompt-id'), null);
  assert.equal(jobProvider(undefined), null);
  // An explicitly other provider is the only case that must not block: a Vast
  // render cannot be allowed to disable the GCP spend ceiling.
  assert.equal(blocksProvider('proxy:vast:abc', 'gcp'), false);
  assert.equal(blocksProvider('proxy:gcp:abc', 'vast'), false);
  assert.equal(blocksProvider('proxy:gcp:abc', 'gcp'), true);
  assert.equal(blocksProvider('proxy:vast:abc', 'vast'), true);
  // Untyped work may be using the same wrapper, so it blocks both.
  assert.equal(blocksProvider('proxy:abc', 'gcp'), true);
  assert.equal(blocksProvider('proxy:abc', 'vast'), true);
  assert.equal(blocksProvider('prompt-id', 'gcp'), true);
});

test('expiry applies to every unfinished state but never to a terminal one', () => {
  const now = 1_700_000_000_000;
  const old = now - STALE_JOB_MS - 1;
  for (const status of ['submitting', 'queued', 'running', 'archiving', 'saving', 'uncertain']) {
    assert.equal(isExpired(status, old, now), true, status);
  }
  for (const status of ['complete', 'failed']) {
    assert.equal(isExpired(status, old, now), false, status);
  }
});

test('poll backoff grows, is capped, and never returns a hot loop', () => {
  assert.ok(pollDelay(0) >= 3000);
  assert.ok(pollDelay(1) > pollDelay(0));
  assert.ok(pollDelay(20) <= 15000);
  for (let attempt = 0; attempt < 40; attempt += 1) {
    assert.ok(Number.isInteger(pollDelay(attempt)));
    assert.ok(pollDelay(attempt) >= 3000 && pollDelay(attempt) <= 15000);
  }
});

test('browser polling policy matches the server policy', () => {
  assert.equal(clientMaxFailures, MAX_POLL_FAILURES);
  for (let attempt = 0; attempt < 25; attempt += 1) {
    assert.equal(clientPollDelay(attempt), pollDelay(attempt));
  }
});
