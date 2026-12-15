-- AgentOS native Pi agent: sessions, bounded run tree (main agent and its coding/task children) and a replayable event journal.
-- Runs interrupted by a Control restart are marked interrupted and never replayed.
CREATE TABLE native_sessions (
 id uuid PRIMARY KEY,
 title text NOT NULL CHECK(length(title) BETWEEN 1 AND 200),
 channel text NOT NULL CHECK(channel IN ('console','discord')),
 external_ref text,
 native_state text,
 created_at timestamptz NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
 updated_at timestamptz NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
 CHECK((channel='console') = (external_ref IS NULL))
);
CREATE UNIQUE INDEX native_sessions_external ON native_sessions(channel,external_ref) WHERE external_ref IS NOT NULL;
CREATE TABLE native_runs (
 id uuid PRIMARY KEY,
 session_id uuid NOT NULL REFERENCES native_sessions(id),
 parent_run_id uuid REFERENCES native_runs(id),
 role text NOT NULL CHECK(role IN ('main','coding','task')),
 idempotency_key text,
 prompt text NOT NULL,
 prompt_hash text NOT NULL CHECK(length(prompt_hash)=64),
 state text NOT NULL CHECK(state IN ('queued','running','succeeded','failed','cancelled','interrupted')),
 final_text text,
 error_code text,
 error_message text,
 model text,
 total_tokens integer NOT NULL DEFAULT 0 CHECK(total_tokens>=0),
 turns integer NOT NULL DEFAULT 0 CHECK(turns>=0),
 created_at timestamptz NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
 started_at timestamptz,
 finished_at timestamptz,
 CHECK((role='main') = (parent_run_id IS NULL)),
 CHECK(idempotency_key IS NULL OR role='main')
);
CREATE UNIQUE INDEX native_runs_idempotency ON native_runs(session_id,idempotency_key) WHERE idempotency_key IS NOT NULL;
CREATE INDEX native_runs_session ON native_runs(session_id,created_at);
CREATE INDEX native_runs_parent ON native_runs(parent_run_id);
CREATE INDEX native_runs_state ON native_runs(state);
CREATE TABLE native_events (
 seq integer PRIMARY KEY,
 session_id uuid NOT NULL REFERENCES native_sessions(id),
 run_id uuid NOT NULL REFERENCES native_runs(id),
 type text NOT NULL,
 payload jsonb NOT NULL,
 created_at timestamptz NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX native_events_session ON native_events(session_id,seq);
