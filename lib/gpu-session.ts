
import {ApiError} from './server';
import {configuredVideoProviders,expectedWrapperIdentity,videoProxy} from './video-proxy';
import {checkPrivateMediaWritable} from './storage';
import {gcpReadContext, gcpRequest, gpuStatus} from './cloud-gpu';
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

function startFunding(minutes: number,now=Date.now()) {
  if(process.env.JOSHBOX_BACKGROUND_ARCHIVE!=='true'||process.env.JOSHBOX_RUNTIME_MODE!=='metered')return null;
  const allowanceUsd=decimal(process.env.JOSHBOX_GCP_VERIFIED_CREDIT_USD);
  const maxSessionUsd=decimal(process.env.JOSHBOX_GCP_MAX_SESSION_USD);
  const fixedUsd=decimal(process.env.JOSHBOX_GCP_MAX_FIXED_SESSION_USD);
  const expires=Date.parse(process.env.JOSHBOX_GCP_START_AUTHORIZED_UNTIL??'');
  if(!allowanceUsd||!maxSessionUsd||fixedUsd===null||!Number.isFinite(expires)||
    now+(minutes+10)*60_000>expires)return null;
  return {allowanceUsd,maxSessionUsd,fixedUsd,expires};
}
export function gpuStartPolicy(){
  const guard=autoPowerLimits();
  const funding=guard&&startFunding(guard.minutes);
  return guard&&funding?{...guard,maxSessionUsd:funding.maxSessionUsd}:null;
}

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
  if (!startFunding(guard.minutes)) throw new ApiError('Verified credits and a current start authorization are required.',503);
  if (!configuredVideoProviders().gcp||!expectedWrapperIdentity('gcp')) throw new ApiError('Configure the authenticated Google Cloud wrapper and expected identity before starting.', 503);
  if (configuredVideoProviders().vast) {
    const vast=await gpuStatus('vast',request).catch(()=>null);
    if(!vast?.configured||vast.status.toLowerCase()!=='stopped')throw error('Confirm the configured Vast.ai instance is stopped before starting Google Cloud.');
  }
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
  const funding=startFunding(guard.minutes,now);
  const exposure= Math.ceil((quote.hourlyUsd*guard.minutes/60+(funding?.fixedUsd??0))*1e6);
  if(!funding||exposure>Math.floor(funding.maxSessionUsd*1e6))throw error('The estimated session exceeds the authorized spending limit.');
  const lock = await execute(
    'INSERT INTO joshbox_gpu_sessions (id,user_id,target,instance_id,requested_at,expires_at,quote_hourly_micros,reserved_micros,grant_expires_at,quoted_at) ' +
    'SELECT ?,?,?,?,?,?,?,?,?,? WHERE NOT EXISTS (SELECT 1 FROM jobs WHERE created_at>? AND ' + activeJobs + ') ' +
    'AND NOT EXISTS (SELECT 1 FROM joshbox_gpu_sessions WHERE closed_at IS NULL) ' +
    'AND ?+COALESCE((SELECT SUM(reserved_micros) FROM joshbox_gpu_sessions WHERE grant_expires_at=?),0)<=? ' +
    'ON CONFLICT DO NOTHING RETURNING id',
    [id,user,context.target,instance.id,now,now + (guard.minutes + 10) * 60_000,Math.ceil(quote.hourlyUsd*1e6),exposure,
      funding.expires,Date.parse(quote.checkedAt),now-STOP_GUARD_MS,exposure,funding.expires,Math.floor(funding.allowanceUsd*1e6)],
  );
  if (!lock.length) throw error('This start is already recorded, or an active session or generation exists.');
  try {
    const latest = await context.read<Instance>(path);
    if (latest.status !== 'TERMINATED' || latest.id !== instance.id || !dedicatedSpot(latest, guard.minutes) ||
      latest.machineType !== instance.machineType || JSON.stringify(latest.disks) !== JSON.stringify(instance.disks) ||
      !startFunding(guard.minutes)) {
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
  if (!current || current.instance.status!=='RUNNING' || current.instance.lastStartTimestamp !== session.bootAt ||
      !deadline || Date.parse(deadline)-Date.now()<60_000) {
    throw error('The managed GPU is stopping or its shutdown deadline is too close. Refresh the instance.');
  }
  const identity=await videoProxy('healthz',{signal:AbortSignal.timeout(5000)},false,'gcp')
    .then(response=>response.json() as Promise<{deployment?:string}>).catch(()=>null);
  if(!identity?.deployment||identity.deployment!==expectedWrapperIdentity('gcp'))throw error('The GPU wrapper identity could not be verified.');
  const claim = await execute(
    'UPDATE joshbox_gpu_sessions SET job_id=? WHERE id=? AND stop_requested_at IS NULL AND closed_at IS NULL RETURNING id',
    [jobId,session.id],
  );
  if (!claim.length) throw error('The managed session is stopping or has ended.');
}

const stopRetryMs = 120_000;
const unusedBootMs = 5 * 60_000;
const automaticStopClaim = `
  UPDATE joshbox_gpu_sessions SET stop_requested_at=?
  WHERE id=? AND stop_requested_at IS ? AND closed_at IS NULL
    AND NOT EXISTS (
      SELECT 1 FROM jobs
      WHERE user_id=joshbox_gpu_sessions.user_id
        AND (remote_id IS NULL OR substr(remote_id, 1, 11) != 'proxy:vast:')
        AND (${activeJobs} OR (status='failed' AND created_at>=joshbox_gpu_sessions.requested_at))
    )
  RETURNING id
`;

async function stopRequestId(sessionId: string) {
  const digest=await crypto.subtle.digest('SHA-256',new TextEncoder().encode('joshbox-stop:'+sessionId));
  const hex=Array.from(new Uint8Array(digest).slice(0,16),byte=>byte.toString(16).padStart(2,'0')).join('');
  return hex.slice(0,8)+'-'+hex.slice(8,12)+'-4'+hex.slice(13,16)+'-8'+hex.slice(17,20)+'-'+hex.slice(20);
}

async function stopOwnedSession(session: Session, request: Request, automatic=false) {
  const current = await readSessionVm(session, request);
  if (!current || !session.bootAt || current.instance.lastStartTimestamp !== session.bootAt ||
    current.instance.status !== 'RUNNING') throw error('JoshBox could not confirm the same managed VM boot. Check Google Cloud.');
  const now = Date.now();
  if (automatic && session.stopping && now-session.stopping<stopRetryMs) return false;
  const claim = automatic
    ? await execute(automaticStopClaim,[now,session.id,session.stopping])
    : await execute(CLAIM_GPU_STOP_SQL,[now,session.id,now - STOP_GUARD_MS]);
  if (!claim.length) throw error('A stop is already pending or a generation is still active. Refresh the instance.');
  try {
    await gcpRequest('stop', request, await stopRequestId(session.id));
  } catch (failure) {
    // A definite permission/quota rejection never started a stop operation.
    // Keep the claim for timeouts and other ambiguous outcomes.
    if(!session.stopping && failure instanceof ApiError && [401,403,429].includes(failure.upstreamStatus??0)){
      await execute('UPDATE joshbox_gpu_sessions SET stop_requested_at=NULL WHERE id=? AND stop_requested_at=? RETURNING id',[session.id,now]);
    }
    throw failure;
  }
  return true;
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
  return stopOwnedSession(session, request, true);
}

// An archive commit and a power API call cannot be atomic. Sweep the saved
// session independently, even when there are no remaining videos to poll.
export async function reconcileManagedGpuSessions(request: Request) {
  if (!autoPowerEnabled()) return;
  const candidates=await execute(`
    SELECT s.user_id FROM joshbox_gpu_sessions s
    WHERE s.closed_at IS NULL
      AND (s.expires_at<=? OR s.stop_requested_at IS NOT NULL OR (s.job_id IS NULL AND s.requested_at<=?) OR EXISTS (
        SELECT 1 FROM jobs WHERE id=s.job_id AND user_id=s.user_id AND status='complete'
      ))
    ORDER BY s.requested_at LIMIT 3
  `,[Date.now(),Date.now()-unusedBootMs]);
  for (const [user] of candidates as [string][]) {
    try {
      let session=await owned(user);
      if(!session)continue;
      const observed=await readSessionVm(session,request);
      if(!observed)continue;
      if(observed.instance.status==='TERMINATED'&&(session.bootAt||Date.now()>=session.expiresAt)){
        await end(session);
        continue;
      }
      if(!session.bootAt){
        // Verify the start receipt before acting on a boot the browser never saw.
        const status=await gpuSessionStatus(user,request);
        if(!status?.ready)continue;
        session=await owned(user);
        if(!session?.bootAt)continue;
      }
      const current=await readSessionVm(session,request);
      if(!current || current.instance.lastStartTimestamp!==session.bootAt)continue;
      if(current.instance.status==='TERMINATED'){
        await end(session);
      } else if(current.instance.status==='RUNNING' && Date.now()<session.expiresAt &&
        (session.jobId || Date.now()-Date.parse(session.bootAt)>=unusedBootMs)){
        await stopOwnedSession(session,request,true);
      }
    } catch {
      console.warn('[joshbox] Managed GPU shutdown could not be confirmed. The provider deadline remains required.');
    }
  }
}
