-- Routines retain their source identity, reviewed template hash and occurrence journal after deletion.
CREATE TABLE agent_routines (
 id uuid PRIMARY KEY,
 name text NOT NULL CHECK(length(name) BETWEEN 1 AND 100),
 source_connection_id uuid NOT NULL,
 source_created_at text NOT NULL,
 template_id uuid NOT NULL REFERENCES resources(id),
 template_hash text NOT NULL CHECK(length(template_hash)=64 AND template_hash NOT GLOB '*[^a-f0-9]*'),
 task text NOT NULL CHECK(length(task) BETWEEN 1 AND 11800),
 interval_seconds integer NOT NULL CHECK(interval_seconds BETWEEN 300 AND 2592000),
 model_connection_id uuid,
 model text,
 state text NOT NULL CHECK(state IN ('active','paused','blocked','deleted')),
 block_reason text,
 revision integer NOT NULL DEFAULT 1 CHECK(revision>0),
 next_due_at integer NOT NULL,
 created_by text NOT NULL,
 created_at timestamptz NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
 updated_at timestamptz NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
 CHECK((model_connection_id IS NULL) = (model IS NULL))
);
CREATE INDEX agent_routines_due ON agent_routines(state,next_due_at);
CREATE TABLE agent_routine_occurrences (
 id uuid PRIMARY KEY,
 routine_id uuid NOT NULL REFERENCES agent_routines(id),
 routine_revision integer NOT NULL,
 scheduled_at integer NOT NULL,
 attempted_at integer NOT NULL,
 source_connection_id uuid NOT NULL,
 request jsonb NOT NULL,
 state text NOT NULL CHECK(state IN ('pending','spawned','failed')),
 run_id uuid UNIQUE REFERENCES runs(id),
 agent_id uuid REFERENCES agents(id),
 error_code text,
 created_at timestamptz NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
 UNIQUE(routine_id,scheduled_at),
 CHECK((state='spawned') = (run_id IS NOT NULL)),
 CHECK((run_id IS NULL) = (agent_id IS NULL))
);
CREATE UNIQUE INDEX agent_routine_pending ON agent_routine_occurrences(routine_id) WHERE state='pending';
CREATE INDEX agent_routine_history ON agent_routine_occurrences(routine_id,scheduled_at DESC);
-- Owner-wide rolling-hour accounting includes failed real attempts and deleted routines, not budget denials.
CREATE INDEX agent_routine_attempted ON agent_routine_occurrences(attempted_at) WHERE error_code IS NULL OR error_code<>'routine_hourly_limit';
