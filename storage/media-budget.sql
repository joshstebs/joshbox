-- Use a private D1 binding reachable only from the metered media Worker.
-- A missing or disabled row permits zero object-store operations.
CREATE TABLE joshbox_media_budget (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  enabled INTEGER NOT NULL DEFAULT 0 CHECK (enabled IN (0, 1)),
  max_bytes INTEGER NOT NULL CHECK (max_bytes BETWEEN 0 AND 10000000000),
  max_puts INTEGER NOT NULL CHECK (max_puts BETWEEN 0 AND 1000000),
  max_reads INTEGER NOT NULL CHECK (max_reads BETWEEN 0 AND 10000000),
  max_daily_ops INTEGER NOT NULL CHECK (max_daily_ops BETWEEN 0 AND 100000),
  reserved_bytes INTEGER NOT NULL DEFAULT 0 CHECK (reserved_bytes >= 0),
  reserved_puts INTEGER NOT NULL DEFAULT 0 CHECK (reserved_puts >= 0),
  reserved_reads INTEGER NOT NULL DEFAULT 0 CHECK (reserved_reads >= 0),
  write_key TEXT,
  reserved_day TEXT NOT NULL DEFAULT '',
  reserved_daily_ops INTEGER NOT NULL DEFAULT 0 CHECK (reserved_daily_ops >= 0)
) STRICT;

INSERT INTO joshbox_media_budget (id, max_bytes, max_puts, max_reads, max_daily_ops)
VALUES (1, 0, 0, 0, 0);

CREATE TABLE joshbox_media_write_attempts (
  object_key TEXT PRIMARY KEY,
  attempts INTEGER NOT NULL CHECK (attempts BETWEEN 1 AND 3)
) STRICT;

CREATE TRIGGER joshbox_record_media_write
AFTER UPDATE OF reserved_puts ON joshbox_media_budget
WHEN NEW.reserved_puts > OLD.reserved_puts
BEGIN
  INSERT INTO joshbox_media_write_attempts (object_key, attempts)
  VALUES (NEW.write_key, 1)
  ON CONFLICT(object_key) DO UPDATE SET attempts = attempts + 1;
END;
