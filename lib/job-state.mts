// Durable job-state helpers. Pure functions so the state machine is testable
// without a database or a GPU.
export const TERMINAL_STATUSES = ['complete', 'failed'] as const;
export const ACTIVE_STATUSES = ['submitting', 'queued', 'running', 'archiving', 'saving', 'uncertain'] as const;

// A job that has not advanced in this long can no longer be trusted to finish.
export const STALE_JOB_MS = 6 * 60 * 60 * 1000;
// The archive copy must finish well inside the Vercel function lifetime. Hobby
// caps a function at 60 s regardless of an exported maxDuration, so the transfer
// budget is 45 s and is verified by a test rather than by a comment.
export const FUNCTION_CEILING_MS = 60_000;
export const ARCHIVE_BUDGET_MS = 45_000;
// An unfinished job stops blocking GPU shutdown after this long, so a wedged
// job can never make the billable instance impossible to stop.
export const STOP_GUARD_MS = 2 * 60 * 60 * 1000;

export type JobStatus = (typeof ACTIVE_STATUSES)[number] | (typeof TERMINAL_STATUSES)[number];

export function isTerminal(status: string): boolean {
  return (TERMINAL_STATUSES as readonly string[]).includes(status);
}

export function isActive(status: string): boolean {
  return (ACTIVE_STATUSES as readonly string[]).includes(status);
}

/** Maps the wrapper's status vocabulary onto the studio's. */
export function statusFromRemote(remote: string | undefined): JobStatus {
  switch (remote) {
    case 'failed': return 'failed';
    case 'uncertain': return 'uncertain';
    case 'complete': return 'complete';
    // The wrapper writes the finished file before reporting; treat it as archiving.
    case 'saving': return 'archiving';
    case 'submitting': return 'submitting';
    case 'queued': return 'queued';
    default: return 'running';
  }
}

/** True when an unfinished job is old enough that polling can never recover it. */
export function isExpired(status: string, updatedAt: number, now = Date.now(), maxAge = STALE_JOB_MS): boolean {
  if (!isActive(status)) return false;
  if (!Number.isFinite(updatedAt) || updatedAt <= 0) return true;
  return now - updatedAt > maxAge;
}

export type PriorJobState = { status: string; updatedAt: number; remoteId?: string | null };
export type PriorJobDecision =
  | 'none'          // no job with this id yet
  | 'complete'      // already saved; return it instead of rendering again
  | 'resume'        // same GPU, still active; poll instead of resubmitting
  | 'expired'       // same GPU, but the attempt can never finish
  | 'reclaim'       // different GPU and the old attempt is finished or expired
  | 'conflict-provider' // different GPU, still active there
  | 'conflict-failed'   // same GPU, already failed
  | 'conflict-other';   // id belongs to a non-proxy (legacy) job

/** Decides whether a client request ID may be reused when the selected GPU
 *  provider changes. A request id is only an idempotency key scoped to one
 *  user: a provider switch changes the remote id, so it must not read as
 *  "another job". A live attempt on another GPU still blocks a second render,
 *  and a failed or expired attempt may be reclaimed for the new provider. */
export function decidePriorJob(prior: PriorJobState | null | undefined, remoteId: string, now = Date.now()): PriorJobDecision {
  if (!prior) return 'none';
  if (prior.status === 'complete') return 'complete';
  if (typeof prior.remoteId !== 'string') return 'conflict-other';
  if (prior.remoteId === remoteId) {
    if (prior.status === 'failed') return 'conflict-failed';
    return isExpired(prior.status, prior.updatedAt, now) ? 'expired' : 'resume';
  }
  if (prior.status === 'failed' || isExpired(prior.status, prior.updatedAt, now)) return 'reclaim';
  return 'conflict-provider';
}

/** GPU stop guard: only recent unfinished work may block a shutdown. */
export function isBlockingJobStatus(status: string, updatedAt: number, now = Date.now()): boolean {
  if (!isActive(status)) return false;
  if (!Number.isFinite(updatedAt) || updatedAt <= 0) return false;
  return now - updatedAt <= STOP_GUARD_MS;
}

/** Which managed GPU a job runs on, from its remote id (see `visibleJob`). */
export function jobProvider(remoteId: unknown): 'gcp' | 'vast' | 'default' | null {
  if (typeof remoteId !== 'string' || !remoteId.startsWith('proxy:')) return null;
  if (remoteId.startsWith('proxy:gcp:')) return 'gcp';
  if (remoteId.startsWith('proxy:vast:')) return 'vast';
  return 'default';
}

/** True when an unfinished job could still be running on this provider's GPU.
 *  A job with no explicit provider (legacy `proxy:` or direct ComfyUI) blocks
 *  every provider, because it may be using the same wrapper; only a job that
 *  names a different provider is excluded. That keeps a Vast render from
 *  disabling the spend ceiling on a GCP instance. */
export function blocksProvider(remoteId: unknown, provider: 'gcp' | 'vast'): boolean {
  const owner = jobProvider(remoteId);
  return owner === null || owner === 'default' || owner === provider;
}

/** Poll cadence: gentle backoff with a ceiling, so a 40 minute render does not
 * hammer the API and a flaky network recovers instead of wedging the UI. */
export function pollDelay(attempt: number): number {
  const base = Math.min(15000, 3000 * Math.pow(1.6, Math.max(0, attempt)));
  return Math.round(base);
}

/** After this many consecutive failed status checks, stop polling and let the
 * user decide instead of spinning forever. */
export const MAX_POLL_FAILURES = 8;

// Keep the stop claim and its job check in one SQLite write. A job may claim
// the session after the request's initial status check.
export const CLAIM_GPU_STOP_SQL = `
  UPDATE joshbox_gpu_sessions
  SET stop_requested_at=?
  WHERE id=? AND stop_requested_at IS NULL AND closed_at IS NULL
    AND NOT EXISTS (
      SELECT 1 FROM jobs
      WHERE user_id=joshbox_gpu_sessions.user_id
        AND status IN (${ACTIVE_STATUSES.map(status => "'" + status + "'").join(',')})
        AND updated_at>=? AND updated_at>0
        AND (remote_id IS NULL OR substr(remote_id, 1, 11) != 'proxy:vast:')
    )
  RETURNING id
`;
