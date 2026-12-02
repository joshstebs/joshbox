#!/usr/bin/env node
// Manage a verified GPU and its private egress for an approved session.
//
//   node scripts/gpu-session.mjs up        create NAT if needed, start the VM
//   node scripts/gpu-session.mjs down      stop the VM, delete NAT if unused
//   node scripts/gpu-session.mjs status    what exists and what it costs
//   node scripts/gpu-session.mjs snapshot  one-off disk snapshot (billed)
//
// The tunnel itself is free; Cloud NAT is what lets a private VM reach
// Cloudflare. Keeping it while the VM is stopped is pure idle spend, so `down`
// removes it and `up` recreates it. Deletion is refused while any other VM in
// the region is not TERMINATED. The router is never deleted: it is not billed
// while idle, and this script only knows the NAT name it manages, so removing
// the router could take a differently named NAT down with it.
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

const config = {
  project: process.env.GCP_INSTANCE_PROJECT,
  zone: process.env.GCP_INSTANCE_ZONE,
  instance: process.env.GCP_INSTANCE_NAME,
  router: process.env.GCP_NAT_ROUTER,
  nat: process.env.GCP_NAT_NAME,
  network: process.env.GCP_NAT_NETWORK || 'default',
  subnet: process.env.GCP_NAT_SUBNET,
  diskGb: Number(process.env.GCP_DISK_GB || '200'),
};

// Toronto pd-balanced is an example disk rate. Public NAT charges for
// assigned VMs, traffic and external addresses separately.
const DISK_USD_PER_GB_MONTH = Number(process.env.GCP_DISK_USD_PER_GB_MONTH || '0.11');
const NAT_PUBLIC_IP_USD_PER_HOUR = 0.005;

export function regionForZone(zone) {
  const match = /^([a-z]+-[a-z]+\d+)-[a-z]$/.exec(zone || '');
  if (!match) throw new Error(`Unrecognised zone: ${zone}`);
  return match[1];
}

export function idleCostUsd({ diskGb, natPresent, natPublicIpCount, diskUsdPerGbMonth = DISK_USD_PER_GB_MONTH }) {
  const disk = diskGb * diskUsdPerGbMonth;
  const nat = natPresent === false ? 0 : natPresent === true &&
    Number.isSafeInteger(natPublicIpCount) && natPublicIpCount >= 0
    ? NAT_PUBLIC_IP_USD_PER_HOUR * natPublicIpCount * 24 * 30 : null;
  return { disk: round(disk), nat: nat === null ? null : round(nat), total: nat === null ? null : round(disk + nat) };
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

function natExists() {
  return gcloud([
    'compute', 'routers', 'nats', 'describe', config.nat, `--router=${config.router}`,
    `--region=${regionForZone(config.zone)}`, `--project=${config.project}`,
  ], { allowFailure: true }).ok;
}

// Read the router once so permission errors cannot masquerade as absent NAT.
function sessionNat() {
  if (!process.env.GCP_NAT_ROUTER || !process.env.GCP_NAT_NAME || !config.subnet) {
    throw new Error('Set GCP_NAT_ROUTER, GCP_NAT_NAME and GCP_NAT_SUBNET to the verified session resources.');
  }
  const region = regionForZone(config.zone);
  const router = JSON.parse(gcloud(['compute', 'routers', 'describe', config.router,
    `--region=${region}`, `--project=${config.project}`, '--format=json']).out);
  const vm = JSON.parse(gcloud(['compute', 'instances', 'describe', config.instance,
    `--zone=${config.zone}`, `--project=${config.project}`, '--format=json(networkInterfaces)']).out);
  const nic = vm.networkInterfaces?.[0];
  const subnet = nic?.subnetwork;
  if (!subnet || subnet.split('/').at(-1) !== config.subnet ||
      !router.network || router.network !== nic.network || nic.accessConfigs?.length) {
    throw new Error('The configured router and subnet must match the existing private VM.');
  }
  const nat = (router.nats ?? []).find(entry => entry.name === config.nat);
  if (nat && (nat.sourceSubnetworkIpRangesToNat !== 'LIST_OF_SUBNETWORKS' ||
      nat.subnetworks?.length !== 1 || nat.subnetworks[0].name !== subnet ||
      nat.subnetworks[0].sourceIpRangesToNat?.join() !== 'PRIMARY_IP_RANGE')) {
    throw new Error('Existing NAT does not match the dedicated VM-subnet profile. Resolve its scope before continuing.');
  }
  return nat;
}

function ensureNat() {
  if (sessionNat()) return;
  console.log(`creating NAT ${config.nat} on ${config.router} for ${config.subnet}`);
  gcloud(['compute', 'routers', 'nats', 'create', config.nat, `--router=${config.router}`,
    `--region=${regionForZone(config.zone)}`, '--auto-allocate-nat-external-ips',
    `--nat-custom-subnet-ip-ranges=${config.subnet}`, `--project=${config.project}`, '--quiet']);
}

function removeNat() {
  if (!sessionNat()) return;
  console.log(`deleting NAT ${config.nat} (idle cost removed)`);
  gcloud(['compute', 'routers', 'nats', 'delete', config.nat, `--router=${config.router}`,
    `--region=${regionForZone(config.zone)}`, `--project=${config.project}`, '--quiet']);
}

function otherInstancesInRegion() {
  const region = regionForZone(config.zone);
  const { ok, out } = gcloud([
    'compute', 'instances', 'list', `--project=${config.project}`,
    '--filter', `zone:${region} AND status!=TERMINATED`, '--format=value(name)',
  ], { allowFailure: true });
  // A failed query must not read as "nothing else is running": that would let
  // `down` delete NAT out from under another VM. null means "could not confirm".
  if (!ok) return null;
  return out.split(/\s+/).filter(Boolean).filter((name) => name !== config.instance);
}

/** Parse the recurring Compute Engine STOP policy. */
export function runtimeCapFromDescribe(output, maxMinutes = 90) {
  const [action = '', seconds = '', nanos = '0'] = String(output || '').trim().split(/\s+/);
  const value = Number(seconds);
  const fractional = Number(nanos);
  const configured = action === 'STOP' && /^\d+$/.test(seconds) && Number.isSafeInteger(value) && value >= 30 &&
    /^\d+$/.test(nanos) && fractional < 1e9 && value + fractional / 1e9 <= maxMinutes * 60;
  return { configured, action: action || 'none', minutes: configured ? Math.round(value / 60) : null };
}

/** Read Compute Engine's recurring stop policy for this instance. */
function runtimeCap(maxMinutes) {
  const { ok, out } = gcloud([
    'compute', 'instances', 'describe', config.instance,
    `--zone=${config.zone}`, `--project=${config.project}`,
    '--format=value(scheduling.instanceTerminationAction,scheduling.maxRunDuration.seconds,scheduling.maxRunDuration.nanos)',
  ], { allowFailure: true });
  return ok ? runtimeCapFromDescribe(out, maxMinutes) : { configured: false, action: 'unreadable', minutes: null };
}

/** NAT may go only when both facts are confirmed. */
export function natRemovable(status, others) {
  return status === 'TERMINATED' && Array.isArray(others) && others.length === 0;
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
  if (status === 'RUNNING' || status === 'STAGING' || status === 'PROVISIONING') return;
  if (status !== 'TERMINATED') throw new Error(`Cannot start from state ${status}.`);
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
  const finalStatus = waitForStatus(['RUNNING'], 10);
  if (finalStatus !== 'RUNNING') {
    // Creating NAT for a VM that is not up is idle billing for nothing. `up` is
    // idempotent, so rerunning it once the instance is RUNNING finishes the job.
    throw new Error(`${config.instance} did not reach RUNNING within 10 minutes (currently ${finalStatus}). No NAT was created, so nothing is billing for egress. Check the instance, then rerun up.`);
  }
}

function requireSessionTarget() {
  const variables = ['GCP_INSTANCE_PROJECT', 'GCP_INSTANCE_ZONE', 'GCP_INSTANCE_NAME'];
  const missing = variables.filter(name => !process.env[name]?.trim());
  if (missing.length) throw new Error('Set the verified GPU target before using this command: ' + missing.join(', '));
}

function verifyRuntimeCap() {
  // Starting from here bypasses the Studio's Start gate, so the independent
  // spend safeguard has to be enforced here: Compute Engine's recurring STOP
  // policy is the only cap that still fires when the app is not polling.
  const configuredMax = Number(process.env.GCP_MAX_RUNTIME_MINUTES || '90');
  const maxMinutes = Number.isFinite(configuredMax) && configuredMax > 0 ? configuredMax : 90;
  const cap = runtimeCap(maxMinutes);
  if (!cap.configured) {
    throw new Error(
      `Refusing to start: no recurring Compute Engine STOP limit within ${maxMinutes} minutes (saw ${cap.action}). ` +
        'Early shutdown depends on Studio or its scheduled Worker, so it cannot replace this cap. Set it first, then rerun up:\n' +
        `  gcloud compute instances set-scheduling ${config.instance} --zone=${config.zone} --project=${config.project} ` +
        '--max-run-duration=<approved-duration> --instance-termination-action=STOP',
    );
  }
  return {cap, maxMinutes};
}

function preflight() {
  requireSessionTarget();
  const status = instanceStatus();
  if (status !== 'TERMINATED') throw new Error(`Expected a stopped GPU for preflight; saw ${status}.`);
  const {cap} = verifyRuntimeCap();
  const nat = sessionNat();
  console.log(`Preflight passed for ${config.project}/${config.zone}/${config.instance}: STOP cap ${cap.minutes} min; scoped NAT ${nat ? 'present' : 'absent'}.`);
}

function up() {
  requireSessionTarget();
  const status = instanceStatus();
  if (status === 'MISSING') throw new Error(`Instance ${config.instance} does not exist.`);
  const {cap, maxMinutes} = verifyRuntimeCap();
  console.log(`runtime cap: ${cap.minutes} min, Compute Engine STOP`);
  if (status === 'TERMINATED' || status === 'RUNNING') sessionNat();
  // Start first: if the zone is out of capacity, no NAT is created and left
  // billing for a GPU that never came up.
  startInstance(status);
  const currentStatus = instanceStatus();
  if (currentStatus !== 'RUNNING') {
    throw new Error(`NAT creation skipped: ${config.instance} is ${currentStatus}. Rerun up when it reaches RUNNING.`);
  }
  const deadline = gcloud(['compute', 'instances', 'describe', config.instance,
    `--zone=${config.zone}`, `--project=${config.project}`,
    '--format=value(resourceStatus.terminationTimestamp)']).out;
  const remaining = Date.parse(deadline) - Date.now();
  if (!(remaining > 0 && remaining <= maxMinutes * 60_000)) {
    throw new Error('NAT creation skipped: no active Compute Engine shutdown deadline within the session budget. Run gpu:down.');
  }
  ensureNat();
  console.log(`instance: ${instanceStatus()} · NAT present: ${natExists()}`);
  console.log('Next: open JoshBox, choose Google Cloud, confirm the workflow is ready.');
}

function down() {
  requireSessionTarget();
  const state = instanceStatus();
  if (state === 'RUNNING' || state === 'STAGING') {
    console.log(`stopping ${config.instance}`);
    gcloud(['compute', 'instances', 'stop', config.instance, `--zone=${config.zone}`,
      `--project=${config.project}`, '--quiet']);
    console.log('waiting for TERMINATED…');
    const stopped = waitForStatus(['TERMINATED'], 10);
    if (stopped !== 'TERMINATED') {
      // Deleting NAT under a VM that is still stopping or running cuts its egress.
      throw new Error(`${config.instance} did not reach TERMINATED within 10 minutes (currently ${stopped}). NAT was kept; rerun down once the instance is TERMINATED.`);
    }
  }
  // Re-read: only a confirmed TERMINATED instance makes the NAT idle.
  const finalStatus = instanceStatus();
  if (!config.router || !config.nat || !config.subnet) {
    console.log('NAT was left in place because its dedicated session profile is missing.');
    statusReport(finalStatus, null);
    return;
  }
  const others = otherInstancesInRegion();
  if (!natRemovable(finalStatus, others)) {
    const reason = finalStatus !== 'TERMINATED'
      ? `${config.instance} is ${finalStatus}, not TERMINATED`
      : others === null
        ? 'other VMs in this region could not be listed'
        : `other VMs in this region are not terminated (${others.join(', ')})`;
    console.log(`keeping NAT: ${reason}`);
  } else {
    removeNat();
  }
  status();
}

function statusReport(state, nat) {
  console.log(`instance ${config.instance}: ${state}`);
  console.log(`NAT: ${nat === null ? 'unverified' : nat ? 'present' : 'absent'}`);
  const ipCount = process.env.GCP_NAT_PUBLIC_IP_COUNT;
  const cost = idleCostUsd({ diskGb: config.diskGb, natPresent: nat,
    natPublicIpCount: ipCount ? Number(ipCount) : undefined });
  console.log(`estimated disk: $${cost.disk} USD/mo. ` + (cost.total === null
    ? 'Verify the billed external NAT addresses before estimating idle networking.'
    : `With idle NAT addresses: $${cost.total} USD/mo, excluding snapshots and other resources.`));
  if (state !== 'TERMINATED') console.log('GPU compute may also be billing while the instance is up.');
}

function status() {
  requireSessionTarget();
  const state = instanceStatus();
  const nat = config.router && config.nat && config.subnet ? !!sessionNat() : null;
  statusReport(state, nat);
}

function snapshot() {
  requireSessionTarget();
  const name = `${config.instance}-manual-${new Date().toISOString().slice(0, 10).replaceAll('-', '')}`;
  const disk = gcloud(['compute', 'instances', 'describe', config.instance, `--zone=${config.zone}`,
    `--project=${config.project}`, '--format=value(disks[0].source.basename())']).out;
  console.log(`snapshotting ${disk} as ${name} (billed storage; delete manually when done)`);
  gcloud(['compute', 'snapshots', 'create', name, `--source-disk=${disk}`, `--source-disk-zone=${config.zone}`,
    `--storage-location=${regionForZone(config.zone)}`, `--project=${config.project}`, '--quiet']);
  console.log(`created ${name}`);
}

// Only run when executed directly; importing for tests must be side-effect free.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const command = process.argv[2];
  try {
    if (command === 'preflight') preflight();
    else if (command === 'up') up();
    else if (command === 'down') down();
    else if (command === 'status') status();
    else if (command === 'snapshot') snapshot();
    else {
      console.error('Usage: node scripts/gpu-session.mjs preflight|up|down|status|snapshot');
      process.exitCode = 64;
    }
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
