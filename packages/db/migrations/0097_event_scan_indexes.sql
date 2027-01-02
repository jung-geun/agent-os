-- aos:compat expand
-- Lookups that read every event (or every background job) on Control's only connection, so nothing else ran meanwhile.
-- Partial: only the few rows of each kind are indexed; model and tool output does not grow them.
CREATE INDEX IF NOT EXISTS native_events_ask ON native_events(json_extract(payload,'$.askId'),seq DESC)
 WHERE type='run.question';
CREATE INDEX IF NOT EXISTS native_events_question ON native_events(created_at)
 WHERE type='run.question';
CREATE INDEX IF NOT EXISTS native_events_session_question ON native_events(session_id,seq)
 WHERE type='run.question';
CREATE INDEX IF NOT EXISTS native_events_taint_ask ON native_events(json_extract(payload,'$.askId'))
 WHERE type='safety.taint_confirm' AND json_extract(payload,'$.state')='asked';
CREATE INDEX IF NOT EXISTS native_events_denied ON native_events(seq DESC)
 WHERE type='safety.permission_denied';
CREATE INDEX IF NOT EXISTS native_events_temp_exec ON native_events(seq DESC)
 WHERE type='tool.start' AND json_extract(payload,'$.name')='exec' AND json_extract(payload,'$.input.command') LIKE '%/tmp/%';
CREATE INDEX IF NOT EXISTS native_background_jobs_pending ON native_background_jobs(started_at)
 WHERE state='running' OR delivered_at IS NULL;
