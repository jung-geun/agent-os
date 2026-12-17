-- aos:compat expand
-- Reading a run's own steps (a conversation's runs with who sent them, a run's newest step, its tool calls, a run being watched) went
-- through native_events without an index on run_id: every such lookup scanned the whole journal, and a conversation's snapshot did it
-- once per run (seconds for a long one). An index only: an older Control keeps working with it, and SQLite uses it on its own.
CREATE INDEX IF NOT EXISTS native_events_run ON native_events(run_id,type,seq);
