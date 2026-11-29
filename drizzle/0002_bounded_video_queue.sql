-- Capacity is reserved atomically by the generate handler (three unfinished jobs).
-- Existing jobs and their idempotency keys are preserved.
DROP INDEX IF EXISTS one_active_job_per_user;
