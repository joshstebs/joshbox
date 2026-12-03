-- Apply once to the jobs D1 database after gpu-sessions.sql.
-- NULL means the session predates authorization accounting.
ALTER TABLE joshbox_gpu_sessions ADD COLUMN quote_hourly_micros INTEGER;
ALTER TABLE joshbox_gpu_sessions ADD COLUMN reserved_micros INTEGER;
ALTER TABLE joshbox_gpu_sessions ADD COLUMN grant_expires_at INTEGER;
ALTER TABLE joshbox_gpu_sessions ADD COLUMN quoted_at INTEGER;
