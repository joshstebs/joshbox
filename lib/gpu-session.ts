
import {ApiError} from './server';
import {configuredVideoProviders} from './video-proxy';
import {checkPrivateMediaWritable} from './storage';
import {gcpReadContext, gcpRequest} from './cloud-gpu';
import {queryDataService} from './data-client.mts';
import {googleQuotes} from './gpu-markets';
import {CLAIM_GPU_STOP_SQL, STOP_GUARD_MS} from './job-state.mts';
import {decimal} from './gpu-quotes.mts';
import {gcpRuntimeGuard} from './instance-controls.mts';
import type {VideoProvider} from './video-provider.mts';

export const autoPowerEnabled = () => process.env.JOSHBOX_GCP_AUTO_POWER === 'true';

function limits() {
  const hourlyUsd = decimal(process.env.JOSHBOX_GCP_MAX_HOURLY_USD);
  const minutes = decimal(process.env.GCP_MAX_RUNTIME_MINUTES);
  if (!hourlyUsd || hourlyUsd > 1 || !minutes || !Number.isInteger(minutes) || minutes < 10 || minutes > 90) return null;
  return {hourlyUsd, minutes};
}
export const autoPowerLimits = () => autoPowerEnabled() ? limits() : null;

type Session = {
  id: string; target: string; instanceId: string; requestedAt: number; expiresAt: number;
  operation: string | null; bootAt: string | null; jobId: string | null; stopping: number | null;
};
type Instance = Record<string, unknown> & {
  id?: string; status?: string; labels?: Record<string, string>; resourcePolicies?: string[];
  scheduling?: {provisioningModel?: string; automaticRestart?: boolean; gracefulShutdown?: {enabled?: boolean}};
  lastStartTimestamp?: string;
};
const activeJobs = "status IN ('submitting','queued','running','archiving','saving','uncertain')";
const reply = {headers: {'Cache-Control': 'private, no-store'}};
const error = (message: string) => new ApiError(message, 409);
const execute = async (sql: string, params: unknown[]) => (await queryDataService(sql, params, 'all')).rows;
const owned = async (user: string): Promise<Session | null> => {
  const [row] = await execute(
    'SELECT id,target,instance_id,requested_at,expires_at,operation,boot_at,job_id,stop_requested_at FROM joshbox_gpu_sessions WHERE user_id=? AND closed_at IS NULL',
    [user],
  );
  if (!Array.isArray(row)) return null;
  const [id, target, instanceId, requestedAt, expiresAt, operation, bootAt, jobId, stopping] = row;
  return {id,target,instanceId,requestedAt,expiresAt,operation,bootAt,jobId,stopping};
};
const end = (session: Session) => execute('UPDATE joshbox_gpu_sessions SET closed_at=? WHERE id=? AND closed_at IS NULL RETURNING id', [Date.now(),session.id]);

function dedicatedSpot(instance: Instance, minutes: number) {
  return instance.labels?.['joshbox-auto-power'] === 'enabled' &&
    instance.scheduling?.provisioningModel === 'SPOT' &&
    instance.scheduling.automaticRestart === false && instance.scheduling.gracefulShutdown?.enabled !== true &&
    !instance.resourcePolicies?.length && gcpRuntimeGuard(instance, minutes).configured;
}

export async function startGpuSession(user: string, request: Request, id: string, acceptedHourly: number) {
  const guard = autoPowerLimits();
  if (!guard) throw new ApiError('Automatic start is disabled or the hourly limit and runtime are invalid.', 503);
  if (!configuredVideoProviders().gcp) throw new ApiError('Configure the authenticated Google Cloud video proxy before starting.', 503);
  await checkPrivateMediaWritable().catch(() => {throw new ApiError('Private gallery storage must be available before starting a GPU.', 503);});
  const context = await gcpReadContext(request);
  if (!context) throw new ApiError('Google Cloud controls are unavailable.', 503);
  const path = 'zones/' + context.zone + '/instances/' + context.name;
  const [pricing, instance] = await Promise.all([googleQuotes(request, true), context.read<Instance>(path)]);
  const quote = pricing.offers.find(offer => offer.target);
  if (!quote || quote.hourlyUsd === null || quote.hourlyUsd > guard.hourlyUsd || quote.hourlyUsd > acceptedHourly ||
    quote.quota !== 'pass' || !dedicatedSpot(instance, guard.minutes) ||
    instance.status !== 'TERMINATED' || !/^\d+$/.test(instance.id ?? '')) {
    throw error('Start requires the dedicated stopped Spot VM, a recurring STOP deadline, verified quota and a fresh price within the confirmed hourly limit.');
  }
  const now = Date.now();
  const lock = await execute(
    'INSERT INTO joshbox_gpu_sessions (id,user_id,target,instance_id,requested_at,expires_at) ' +
    'SELECT ?,?,?,?,?,? WHERE NOT EXISTS (SELECT 1 FROM jobs WHERE user_id=? AND ' + activeJobs + ') ' +
    'ON CONFLICT DO NOTHING RETURNING id',
    [id,user,context.target,instance.id,now,now + (guard.minutes + 10) * 60_000,user],
  );
  if (!lock.length) throw error('This start is already recorded, or an active session or generation exists.');
  try {
    const latest = await context.read<Instance>(path);
    if (latest.status !== 'TERMINATED' || latest.id !== instance.id || !dedicatedSpot(latest, guard.minutes) ||
      latest.machineType !== instance.machineType || JSON.stringify(latest.disks) !== JSON.stringify(instance.disks)) {
      const session = await owned(user);
      if (session) await end(session);
      throw error('The configured VM changed while checking the quote. Refresh before starting.');
    }
    const operation = await gcpRequest('start', request, id);
    const name = operation.name;
    if (typeof name !== 'string' || !/^[a-z0-9-]{1,120}$/.test(name) || String(operation.targetId) !== instance.id) {
      throw new Error('Compute Engine did not return a matching operation.');
    }
    await execute('UPDATE joshbox_gpu_sessions SET operation=? WHERE id=? RETURNING id', [name,id]);
    return Response.json({accepted: true, message: 'Start requested. JoshBox will check for the GPU and its installed workflows.'}, reply);
  } catch (failure) {
    if (failure instanceof ApiError && failure.status === 409) throw failure;
    throw new ApiError('Start could not be confirmed. Check instance status. JoshBox will not repeat the start, and the VM has its own STOP deadline.', 502);
  }
}

async function readSessionVm(session: Session, request: Request) {
  const context = await gcpReadContext(request);
  if (!context || context.target !== session.target) return null;
  const path = 'zones/' + context.zone;
  const instance = await context.read<Instance>(path + '/instances/' + context.name);
  if (instance.id !== session.instanceId) return null;
  return {context, instance, path};
}

export async function gpuSessionStatus(user: string, request: Request) {
  if (!autoPowerEnabled()) return null;
  const session = await owned(user);
  if (!session) return null;
  const current = await readSessionVm(session, request);
  if (!current) return {state: 'unverified', ready: false};
  const {context, instance, path} = current;
  const operation = session.operation
    ? await context.read<{status?: string; targetId?: string; error?: unknown}>(path + '/operations/' + session.operation).catch(() => null)
    : null;
  const ownOperation = operation?.status === 'DONE' && String(operation.targetId) === session.instanceId;
  if (instance.status === 'TERMINATED' && ((ownOperation && operation.error) || session.bootAt || Date.now() >= session.expiresAt)) {
    await end(session);
    return {state: 'ended', ready: false, message: ownOperation&&operation.error?'Google Cloud reported a start failure. Spot capacity or another provider prerequisite may have changed.':undefined};
  }
  if (session.stopping) return {state: 'stopping', ready: false};
  const canStop = instance.status === 'RUNNING' && !!session.bootAt && instance.lastStartTimestamp === session.bootAt;
  const unavailable = session.jobId ? {state: 'assigned', ready: false, canStop} : null;
  if (ownOperation && operation.error) return {state: 'unverified', ready: false};

  const guard = limits();
  const started = Date.parse(instance.lastStartTimestamp ?? '');
  const deadline = guard ? gcpRuntimeGuard(instance, guard.minutes).deadline : null;
  const ready = !!guard && ownOperation && instance.status === 'RUNNING' && !!deadline &&
    dedicatedSpot(instance, guard.minutes) && started >= session.requestedAt - 5000 &&
    Date.parse(deadline) <= started + guard.minutes * 60_000 + 5000 &&
    Date.parse(deadline) - Date.now() >= 60_000 &&
    (!session.bootAt || session.bootAt === instance.lastStartTimestamp);
  if (!ready) return unavailable ?? {state: Date.now() < session.expiresAt ? 'starting' : 'unverified', ready: false};
  if (!session.bootAt) await execute(
    'UPDATE joshbox_gpu_sessions SET boot_at=? WHERE id=? AND boot_at IS NULL AND closed_at IS NULL RETURNING id',
    [instance.lastStartTimestamp,session.id],
  );
  return {state: 'ready', ready: true, id: session.id};
}

export async function claimGpuSession(user: string, provider: VideoProvider, sessionId: string | undefined, jobId: string, request: Request) {
  if (!autoPowerEnabled()) {
    if (sessionId) throw error('The managed GPU session is no longer enabled.');
    return;
  }
  const session = await owned(user);
  if (!session && !sessionId) return;
  if (provider !== 'gcp' || !session || session.id !== sessionId || !session.bootAt || session.stopping ||
    Date.now() >= session.expiresAt) throw error('A managed GPU session is pending or changed. Refresh the instance before generating.');
  const current = await readSessionVm(session, request);
  const guard = limits();
  const deadline = current && guard ? gcpRuntimeGuard(current.instance, guard.minutes).deadline : null;
  if (!current || current.instance.lastStartTimestamp !== session.bootAt || !deadline || Date.parse(deadline)-Date.now()<60_000) {
    throw error('The managed GPU is stopping or its shutdown deadline is too close. Refresh the instance.');
  }
  const claim = await execute(
    'UPDATE joshbox_gpu_sessions SET job_id=? WHERE id=? AND stop_requested_at IS NULL AND closed_at IS NULL RETURNING id',
    [jobId,session.id],
  );
  if (!claim.length) throw error('The managed session is stopping or has ended.');
}

async function stopOwnedSession(session: Session, request: Request) {
  const current = await readSessionVm(session, request);
  if (!current || !session.bootAt || current.instance.lastStartTimestamp !== session.bootAt ||
    current.instance.status !== 'RUNNING') throw error('JoshBox could not confirm the same managed VM boot. Check Google Cloud.');
  const now = Date.now();
  const claim = await execute(CLAIM_GPU_STOP_SQL, [now,session.id,now - STOP_GUARD_MS]);
  if (!claim.length) throw error('A stop is already pending or a generation is still active. Refresh the instance.');
  try {
    await gcpRequest('stop', request);
  } catch (failure) {
    // A definite permission/quota rejection never started a stop operation.
    // Keep the claim for timeouts and other ambiguous outcomes.
    if(failure instanceof ApiError && [401,403,429].includes(failure.upstreamStatus??0)){
      await execute('UPDATE joshbox_gpu_sessions SET stop_requested_at=NULL WHERE id=? AND stop_requested_at=? RETURNING id',[session.id,now]);
    }
    throw failure;
  }
}

export async function stopManagedGpuSession(user: string, request: Request) {
  if (!autoPowerEnabled()) return false;
  const session = await owned(user);
  if (!session) return false;
  await stopOwnedSession(session, request);
  return true;
}

export async function stopSavedGpuSession(user: string, createdAt: number, request: Request) {
  if (!autoPowerEnabled()) return false;
  const session = await owned(user);
  if (!session?.jobId || session.stopping || createdAt < session.requestedAt) return false;
  const [blocking] = await execute('SELECT id FROM jobs WHERE user_id=? AND ' + activeJobs + " AND (remote_id IS NULL OR substr(remote_id, 1, 11) != 'proxy:vast:') LIMIT 1" , [user]);
  if (blocking) return false;
  await stopOwnedSession(session, request);
  return true;
}
