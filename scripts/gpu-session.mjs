#!/usr/bin/env node
// Manage the GPU session lifecycle so Cloud NAT only bills while the box runs.
//
//   node scripts/gpu-session.mjs up        create NAT if needed, start the VM
//   node scripts/gpu-session.mjs down      stop the VM, delete NAT if unused
//   node scripts/gpu-session.mjs status    what exists and what it costs
//   node scripts/gpu-session.mjs snapshot  one-off disk snapshot (billed)
//
// The tunnel itself is free; Cloud NAT is what lets a private VM reach
// Cloudflare. Keeping it while the VM is stopped is pure idle spend, so `down`
// removes it and `up` recreates it. Deletion is refused while any other VM in
// the region is not TERMINATED.
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

const config = {
  project: process.env.GCP_INSTANCE_PROJECT || 'project-1c4c68c8-0b14-481a-80a',
  zone: process.env.GCP_INSTANCE_ZONE || 'northamerica-northeast2-a',
  instance: process.env.GCP_INSTANCE_NAME || 'joshbox-gcp-toronto',
  router: process.env.GCP_NAT_ROUTER || 'joshbox-nane2-router',
  nat: process.env.GCP_NAT_NAME || 'joshbox-nane2-nat',
  network: process.env.GCP_NAT_NETWORK || 'default',
  diskGb: Number(process.env.GCP_DISK_GB || '200'),
};

// Toronto pd-balanced is ~$0.11/GB-month; NAT is $0.044/hour while it exists.
const DISK_USD_PER_GB_MONTH = Number(process.env.GCP_DISK_USD_PER_GB_MONTH || '0.11');
const NAT_USD_PER_HOUR = 0.044;

export function regionForZone(zone) {
  const match = /^([a-z]+-[a-z]+\d+)-[a-z]$/.exec(zone || '');
  if (!match) throw new Error(`Unrecognised zone: ${zone}`);
  return match[1];
}

export function idleCostUsd({ diskGb, natPresent, diskUsdPerGbMonth = DISK_USD_PER_GB_MONTH }) {
  const disk = diskGb * diskUsdPerGbMonth;
  const nat = natPresent ? NAT_USD_PER_HOUR * 24 * 30 : 0;
  return { disk: round(disk), nat: round(nat), total: round(disk + nat) };
}

function round(value) {
  return Math.round(value * 100) / 100;
}

function spawnGcloud(args) {
  // Windows only has gcloud.cmd, and Node refuses to spawn a .cmd without a
  // shell. Going through cmd.exe explicitly avoids the shell:true warning while
  // keeping every argument a separate, quoted token.
  if (process.platform === 'win32') {
    const quote = (value) => (/[\s"]/.test(value) ? `"${value.replaceAll('"', '\\"')}"` : value);
    const line = ['gcloud.cmd', ...args.map(quote)].join(' ');
    return spawnSync('cmd.exe', ['/d', '/s', '/c', line], { encoding: 'utf8' });
  }
  return spawnSync('gcloud', args, { encoding: 'utf8' });
}

function gcloud(args, { allowFailure = false } = {}) {
  const result = spawnGcloud(args);
  if (result.status !== 0 && !allowFailure) {
    const detail = (result.stderr || result.stdout || '').trim();
    throw new Error(`gcloud ${args.join(' ')} failed: ${detail}`);
  }
  return { ok: result.status === 0, out: (result.stdout || '').trim(), err: (result.stderr || '').trim() };
}

function instanceStatus() {
  const { ok, out } = gcloud([
    'compute', 'instances', 'describe', config.instance,
    `--zone=${config.zone}`, `--project=${config.project}`, '--format=value(status)',
  ], { allowFailure: true });
  return ok ? out : 'MISSING';
}

function routerExists() {
  return gcloud([
    'compute', 'routers', 'describe', config.router,
    `--region=${regionForZone(config.zone)}`, `--project=${config.project}`,
  ], { allowFailure: true }).ok;
}

function natExists() {
  return gcloud([
    'compute', 'routers', 'nats', 'describe', config.nat, `--router=${config.router}`,
    `--region=${regionForZone(config.zone)}`, `--project=${config.project}`,
  ], { allowFailure: true }).ok;
}

function ensureNat() {
  const region = regionForZone(config.zone);
  if (!routerExists()) {
    console.log(`creating router ${config.router} (${region})`);
    gcloud(['compute', 'routers', 'create', config.router, `--region=${region}`,
      `--network=${config.network}`, `--project=${config.project}`, '--quiet']);
  }
  if (!natExists()) {
    console.log(`creating NAT ${config.nat} on ${config.router}`);
    gcloud(['compute', 'routers', 'nats', 'create', config.nat, `--router=${config.router}`,
      `--region=${region}`, '--auto-allocate-nat-external-ips', '--nat-all-subnet-ip-ranges',
      `--project=${config.project}`, '--quiet']);
  }
}

function removeNat() {
  const region = regionForZone(config.zone);
  if (!natExists()) return;
  console.log(`deleting NAT ${config.nat} (idle cost removed)`);
  gcloud(['compute', 'routers', 'nats', 'delete', config.nat, `--router=${config.router}`,
    `--region=${region}`, `--project=${config.project}`, '--quiet']);
  if (routerExists()) {
    console.log(`deleting empty router ${config.router}`);
    gcloud(['compute', 'routers', 'delete', config.router, `--region=${region}`,
      `--project=${config.project}`, '--quiet']);
  }
}

function otherInstancesInRegion() {
  const region = regionForZone(config.zone);
  const { ok, out } = gcloud([
    'compute', 'instances', 'list', `--project=${config.project}`,
    '--filter', `zone:${region} AND status!=TERMINATED`, '--format=value(name)',
  ], { allowFailure: true });
  if (!ok) return [];
  return out.split(/\s+/).filter(Boolean).filter((name) => name !== config.instance);
}

function waitForStatus(targets, timeoutMinutes) {
  const deadline = Date.now() + timeoutMinutes * 60_000;
  while (Date.now() < deadline) {
    const status = instanceStatus();
    if (targets.includes(status)) return status;
    spawnSync(process.platform === 'win32' ? 'ping' : 'sleep', process.platform === 'win32' ? ['-n', '6', '127.0.0.1'] : ['5']);
  }
  return instanceStatus();
}

function startInstance(status) {
  if (status === 'RUNNING' || status === 'STAGING') return;
  console.log(`starting ${config.instance}`);
  try {
    gcloud(['compute', 'instances', 'start', config.instance, `--zone=${config.zone}`,
      `--project=${config.project}`, '--quiet']);
  } catch (error) {
    const text = error instanceof Error ? error.message : String(error);
    if (/ZONE_RESOURCE_POOL_EXHAUSTED|resource_availability|stockout/i.test(text)) {
      // Nothing was started, and NAT is deliberately not created until the VM
      // exists, so a stockout leaves zero billable resources behind.
      throw new Error(`No L4 capacity in ${config.zone} right now. Nothing was started and no NAT was created, so there is nothing to clean up. Try again later, or point GCP_INSTANCE_ZONE/GCP_INSTANCE_NAME at a VM in another zone.`);
    }
    throw error;
  }
  console.log(`waiting for RUNNING (was ${status})…`);
  waitForStatus(['RUNNING'], 10);
}

function up() {
  const status = instanceStatus();
  if (status === 'MISSING') throw new Error(`Instance ${config.instance} does not exist.`);
  // Start first: if the zone is out of capacity, no NAT is created and left
  // billing for a GPU that never came up.
  startInstance(status);
  ensureNat();
  console.log(`instance: ${instanceStatus()} · NAT present: ${natExists()}`);
  console.log('Next: open JoshBox, choose Google Cloud, confirm the workflow is ready.');
}

function down() {
  const status = instanceStatus();
  if (status === 'RUNNING' || status === 'STAGING') {
    console.log(`stopping ${config.instance}`);
    gcloud(['compute', 'instances', 'stop', config.instance, `--zone=${config.zone}`,
      `--project=${config.project}`, '--quiet']);
    console.log('waiting for TERMINATED…');
    waitForStatus(['TERMINATED'], 10);
  }
  const others = otherInstancesInRegion();
  if (others.length) {
    console.log(`keeping NAT: other VMs in this region are not terminated (${others.join(', ')})`);
  } else {
    removeNat();
  }
  report();
}

function status() {
  const status = instanceStatus();
  const nat = natExists();
  console.log(`instance ${config.instance}: ${status}`);
  console.log(`router ${config.router}: ${routerExists() ? 'present' : 'absent'} · NAT: ${nat ? 'present (billing)' : 'absent'}`);
  const cost = idleCostUsd({ diskGb: config.diskGb, natPresent: nat });
  console.log(`estimated idle cost: $${cost.total} USD/mo (disk $${cost.disk} + NAT $${cost.nat})`);
  if (status !== 'TERMINATED') console.log('GPU compute may also be billing while the instance is up.');
}

function snapshot() {
  const name = `${config.instance}-manual-${new Date().toISOString().slice(0, 10).replaceAll('-', '')}`;
  const disk = gcloud(['compute', 'instances', 'describe', config.instance, `--zone=${config.zone}`,
    `--project=${config.project}`, '--format=value(disks[0].source.basename())']).out;
  console.log(`snapshotting ${disk} as ${name} (billed storage; delete manually when done)`);
  gcloud(['compute', 'snapshots', 'create', name, `--source-disk=${disk}`, `--source-disk-zone=${config.zone}`,
    `--storage-location=${regionForZone(config.zone)}`, `--project=${config.project}`, '--quiet']);
  console.log(`created ${name}`);
}

function report() {
  const nat = natExists();
  const cost = idleCostUsd({ diskGb: config.diskGb, natPresent: nat });
  console.log(`idle cost now: $${cost.total} USD/mo · instance ${instanceStatus()}`);
}

// Only run when executed directly; importing for tests must be side-effect free.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const command = process.argv[2];
  try {
    if (command === 'up') up();
    else if (command === 'down') down();
    else if (command === 'status') status();
    else if (command === 'snapshot') snapshot();
    else {
      console.error('Usage: node scripts/gpu-session.mjs up|down|status|snapshot');
      process.exitCode = 64;
    }
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
