-- Native agent sessions form a two-level tree, like OpenClaw: a main session (console conversation or Discord channel)
-- and the sub-sessions its agent spawns, one per child agent. A child run lives in its own sub-session; the run tree
-- (parent_run_id) still links it to the run that started it.
ALTER TABLE native_sessions ADD COLUMN parent_session_id uuid REFERENCES native_sessions(id);
CREATE INDEX native_sessions_parent ON native_sessions(parent_session_id);
