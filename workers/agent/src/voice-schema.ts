/** Idempotent bootstrap for the existing agent DB's lazy-schema deployment model. */
const initialization = new WeakMap<D1Database, Promise<void>>();
const statements = [
  "-- Spoken replies store quota/lease/cancellation metadata only: never text, audio or keys.\nCREATE TABLE IF NOT EXISTS voice_usage (\n  user_id TEXT PRIMARY KEY,\n  day TEXT NOT NULL,\n  characters INTEGER NOT NULL,\n  calls INTEGER NOT NULL,\n  minute INTEGER NOT NULL,\n  minute_calls INTEGER NOT NULL,\n  active_id TEXT,\n  active_until INTEGER NOT NULL DEFAULT 0\n)",
  "CREATE TABLE IF NOT EXISTS voice_cancellations (\n  user_id TEXT NOT NULL,\n  request_id TEXT NOT NULL,\n  expires_at INTEGER NOT NULL,\n  PRIMARY KEY (user_id, request_id)\n)"
];
export function ensureVoiceSchema(db: D1Database): Promise<void> {
  const existing = initialization.get(db);
  if (existing) return existing;
  const ready = db.batch(statements.map((sql) => db.prepare(sql))).then(() => undefined).catch((error) => {
    initialization.delete(db);
    throw error;
  });
  initialization.set(db, ready);
  return ready;
}
