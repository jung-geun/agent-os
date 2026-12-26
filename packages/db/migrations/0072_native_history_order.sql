-- aos:compat expand
-- Durable keyset order (unlike rowid, id survives VACUUM); the old query can keep using native_runs_session.
CREATE INDEX IF NOT EXISTS native_runs_history_order ON native_runs(session_id,created_at,id);
