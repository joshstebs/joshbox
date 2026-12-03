export const VIDEO_QUEUE_LIMIT = 3;
export const ACTIVE_VIDEO_STATUSES = ['submitting','queued','running','archiving','saving','uncertain'];
export const activeVideoSql = "status IN ('submitting','queued','running','archiving','saving','uncertain')";

// A single SQLite statement reserves a bounded slot, including concurrent tabs.
// The primary key remains the idempotency key; ownership is never inferred from it.
export function reserveVideoSql(reclaim = false) {
  const room = `(SELECT COUNT(*) FROM jobs WHERE user_id=? AND ${activeVideoSql}) < ${VIDEO_QUEUE_LIMIT}`;
  return reclaim
    ? `UPDATE jobs SET prompt=?,negative=?,mode=?,aspect=?,seed=?,duration=?,parent_job_id=?,remote_id=?,status=?,message=?,updated_at=? WHERE id=? AND user_id=? AND remote_id=? AND status=? AND updated_at=? AND ${room} RETURNING id`
    : `INSERT INTO jobs (id,user_id,kind,media,created_at,prompt,negative,mode,aspect,seed,duration,parent_job_id,remote_id,status,message,updated_at) SELECT ?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,? WHERE ${room} ON CONFLICT(id) DO NOTHING RETURNING id`;
}
