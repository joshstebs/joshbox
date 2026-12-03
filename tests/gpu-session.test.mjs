import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from 'node:test';
import assert from 'node:assert/strict';
import { regionForZone, idleCostUsd, runtimeCapFromDescribe, natRemovable } from '../scripts/gpu-session.mjs';

test('region derives from a zone', () => {
  assert.equal(regionForZone('northamerica-northeast2-a'), 'northamerica-northeast2');
  assert.equal(regionForZone('us-central1-a'), 'us-central1');
  assert.throws(() => regionForZone('not-a-zone'));
});

test('idle cost separates disk from NAT', () => {
  const withNat = idleCostUsd({ diskGb: 200, natPresent: true, natPublicIpCount: 1 });
  const withoutNat = idleCostUsd({ diskGb: 200, natPresent: false });
  assert.equal(withoutNat.disk, 22);
  assert.equal(withoutNat.nat, 0);
  assert.equal(withNat.nat, 3.6);
  assert.equal(withNat.total, 25.6);
  assert.equal(idleCostUsd({ diskGb: 200, natPresent: true }).total, null);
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
  assert.equal(runtimeCapFromDescribe('STOP\t5401').configured, false);
  assert.equal(runtimeCapFromDescribe('STOP\t5400\t1').configured, false);
  assert.equal(runtimeCapFromDescribe('STOP\t3600', 45).configured, false);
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

test('gpu:up skips NAT while the VM is still STAGING', { skip: process.platform === 'win32' }, () => {
  const dir = mkdtempSync(join(tmpdir(), 'joshbox-gcloud-'));
  try {
    writeFileSync(join(dir, 'gcloud'), `#!/bin/sh
case "$*" in
  *scheduling.instanceTerminationAction*) printf 'STOP\\t3600\\t0\\n' ;;
  *'--format=value(status)'*) printf 'STAGING\\n' ;;
  *) echo unexpected-gcloud-call >&2; exit 99 ;;
esac
`, { mode: 0o700 });
    const result = spawnSync(process.execPath, [fileURLToPath(new URL('../scripts/gpu-session.mjs', import.meta.url)), 'up'], {
      env: { ...process.env, PATH: dir + ':' + process.env.PATH, GCP_MAX_RUNTIME_MINUTES: '90', GCP_INSTANCE_PROJECT: 'test', GCP_INSTANCE_ZONE: 'us-central1-a', GCP_INSTANCE_NAME: 'test-vm' },
      encoding: 'utf8',
    });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /NAT creation skipped: .* is STAGING/);
    assert.doesNotMatch(result.stdout + result.stderr, /unexpected-gcloud-call|creating NAT|creating router/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a region-wide NAT cannot be adopted as a session NAT', { skip: process.platform === 'win32' }, () => {
  const dir = mkdtempSync(join(tmpdir(), 'joshbox-gcloud-'));
  try {
    writeFileSync(join(dir, 'gcloud'), `#!/bin/sh
case "$*" in
  *scheduling.instanceTerminationAction*) printf 'STOP\\t3600\\t0\\n' ;;
  *'--format=value(status)'*) printf 'TERMINATED\\n' ;;
  *'routers describe'*) printf '%s' '{"network":"network","nats":[{"name":"session","sourceSubnetworkIpRangesToNat":"ALL_SUBNETWORKS_ALL_IP_RANGES"}]}' ;;
  *'--format=json(networkInterfaces)'*) printf '%s' '{"networkInterfaces":[{"network":"network","subnetwork":"region/subnet"}]}' ;;
  *) echo unexpected-gcloud-call >&2; exit 99 ;;
esac
`, { mode: 0o700 });
    const result = spawnSync(process.execPath, [fileURLToPath(new URL('../scripts/gpu-session.mjs', import.meta.url)), 'up'], {
      env: { ...process.env, PATH: dir + ':' + process.env.PATH, GCP_MAX_RUNTIME_MINUTES: '90', GCP_INSTANCE_PROJECT: 'test', GCP_INSTANCE_ZONE: 'us-central1-a', GCP_INSTANCE_NAME: 'test-vm',
        GCP_NAT_ROUTER: 'router', GCP_NAT_NAME: 'session', GCP_NAT_SUBNET: 'subnet' },
      encoding: 'utf8',
    });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /Existing NAT does not match the dedicated VM-subnet profile/);
    assert.doesNotMatch(result.stdout + result.stderr, /unexpected-gcloud-call|starting|creating NAT/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('GPU commands refuse to guess the live GPU target', () => {
  const env = {...process.env};
  for (const name of ['GCP_INSTANCE_PROJECT', 'GCP_INSTANCE_ZONE', 'GCP_INSTANCE_NAME']) delete env[name];
  const script = fileURLToPath(new URL('../scripts/gpu-session.mjs', import.meta.url));
  for (const command of ['preflight', 'up', 'down', 'status', 'snapshot']) {
    const result = spawnSync(process.execPath, [script, command], {env, encoding: 'utf8'});
    assert.equal(result.status, 1);
    assert.match(result.stderr, /Set the verified GPU target/);
    assert.match(result.stderr, /GCP_INSTANCE_PROJECT, GCP_INSTANCE_ZONE, GCP_INSTANCE_NAME/);
  }
});

test('preflight verifies a stopped instance, STOP cap and NAT scope using read-only calls', { skip: process.platform === 'win32' }, () => {
  const dir = mkdtempSync(join(tmpdir(), 'joshbox-gcloud-'));
  try {
    writeFileSync(join(dir, 'gcloud'), `#!/bin/sh
case "$*" in
  *scheduling.instanceTerminationAction*) printf 'STOP\\t3600\\t0\\n' ;;
  *'--format=value(status)'*) printf 'TERMINATED\\n' ;;
  *'routers describe'*) printf '%s' '{"network":"network","nats":[]}' ;;
  *'--format=json(networkInterfaces)'*) printf '%s' '{"networkInterfaces":[{"network":"network","subnetwork":"region/subnet"}]}' ;;
  *) echo unexpected-gcloud-call >&2; exit 99 ;;
esac
`, { mode: 0o700 });
    const result = spawnSync(process.execPath, [fileURLToPath(new URL('../scripts/gpu-session.mjs', import.meta.url)), 'preflight'], {
      env: { ...process.env, PATH: dir + ':' + process.env.PATH, GCP_MAX_RUNTIME_MINUTES: '90',
        GCP_INSTANCE_PROJECT: 'test', GCP_INSTANCE_ZONE: 'us-central1-a', GCP_INSTANCE_NAME: 'test-vm',
        GCP_NAT_ROUTER: 'router', GCP_NAT_NAME: 'session', GCP_NAT_SUBNET: 'subnet' },
      encoding: 'utf8',
    });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /Preflight passed.*STOP cap 60 min; scoped NAT absent/);
    assert.doesNotMatch(result.stdout + result.stderr, /unexpected-gcloud-call/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('managed stop claim respects active jobs and allows recovery after release', async () => {
  const { DatabaseSync } = await import('node:sqlite');
  const { CLAIM_GPU_STOP_SQL, STOP_GUARD_MS } = await import('../lib/job-state.mts');
  const db = new DatabaseSync(':memory:');
  try {
    db.exec(`
      CREATE TABLE joshbox_gpu_sessions (id TEXT, user_id TEXT, stop_requested_at INTEGER, closed_at INTEGER);
      CREATE TABLE jobs (user_id TEXT, status TEXT, updated_at INTEGER, remote_id TEXT);
      INSERT INTO joshbox_gpu_sessions VALUES ('session', 'owner', NULL, NULL);
    `);
    const now = Date.now();
    const claim = db.prepare(CLAIM_GPU_STOP_SQL);
    const addJob = db.prepare('INSERT INTO jobs VALUES (?, ?, ?, ?)');
    addJob.run('someone-else', 'running', now, 'proxy:gcp:other');
    addJob.run('owner', 'running', now, 'proxy:vast:other');
    addJob.run('owner', 'running', now - STOP_GUARD_MS - 1, 'proxy:gcp:stale');
    addJob.run('owner', 'archiving', now - STOP_GUARD_MS, null);
    assert.equal(claim.get(now, 'session', now - STOP_GUARD_MS), undefined);

    db.exec("UPDATE jobs SET status='failed' WHERE remote_id IS NULL");
    assert.equal(claim.get(now, 'session', now - STOP_GUARD_MS)?.id, 'session');
    assert.equal(claim.get(now, 'session', now - STOP_GUARD_MS), undefined);
  } finally {
    db.close();
  }
});
