-- 0004: free daily question quota — the asker is identified by the daily-rotated
-- IP hash (same bucketing as the hash salt: UTC day + ip). Counting is
-- `ip_hash + created_at >= UTC day start`, so the quota naturally resets at UTC
-- midnight and cannot be correlated across days (D4).
ALTER TABLE questions ADD COLUMN ip_hash TEXT;
CREATE INDEX questions_ip_day_idx ON questions(ip_hash, created_at);
