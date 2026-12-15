-- Routine overlap checks inspect only the newest spawned occurrence, not unbounded history.
CREATE INDEX agent_routine_latest_spawned ON agent_routine_occurrences(routine_id,scheduled_at DESC) WHERE state='spawned';
