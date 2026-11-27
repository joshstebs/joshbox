
-- Apply to the private JoshBox data-service D1 database before enabling auto power.
CREATE TABLE IF NOT EXISTS joshbox_gpu_sessions (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  target TEXT NOT NULL,
  instance_id TEXT NOT NULL,
  requested_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  operation TEXT,
  boot_at TEXT,
  job_id TEXT,
  stop_requested_at INTEGER,
  closed_at INTEGER
);

CREATE UNIQUE INDEX IF NOT EXISTS joshbox_one_gpu_session_per_owner
ON joshbox_gpu_sessions(user_id) WHERE closed_at IS NULL;
