-- Spoken replies store quota/lease/cancellation metadata only: never text, audio or keys.
CREATE TABLE IF NOT EXISTS voice_usage (
  user_id TEXT PRIMARY KEY,
  day TEXT NOT NULL,
  characters INTEGER NOT NULL,
  calls INTEGER NOT NULL,
  minute INTEGER NOT NULL,
  minute_calls INTEGER NOT NULL,
  active_id TEXT,
  active_until INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS voice_cancellations (
  user_id TEXT NOT NULL,
  request_id TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, request_id)
);
