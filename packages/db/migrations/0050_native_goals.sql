-- aos:compat expand
-- Goals and loops of a conversation (apps/control/src/native-goals.ts, docs/goal-loop-advisor.md). New tables only: an older Control
-- never reads them and keeps working while both generations share the database (a goal simply does not continue there).
-- A goal (`/goal <objective> [--until …]`): the agent works, and after each run of the conversation an evaluator model judges whether
-- the objective (and its completion condition) is met; if not, its note becomes the next run's instruction, until it is met, a limit
-- (iterations, minutes, tokens) is reached, or the owner stops it. At most one goal of a conversation is open (active or paused).
-- `last_run_id`: the run last evaluated (so a restart neither evaluates it twice nor loses the continuation); `verdict`: the latest
-- evaluation ({done, summary, next, model, cost}); `requester`: who set it (the continuations work for them).
CREATE TABLE native_goals (
 id uuid PRIMARY KEY,
 session_id uuid NOT NULL REFERENCES native_sessions(id),
 objective text NOT NULL CHECK(length(objective) BETWEEN 1 AND 4000),
 until_text text CHECK(until_text IS NULL OR length(until_text)<=2000),
 state text NOT NULL DEFAULT 'active' CHECK(state IN ('active','paused','done','stopped','limit')),
 iteration integer NOT NULL DEFAULT 0 CHECK(iteration>=0),
 max_iterations integer NOT NULL CHECK(max_iterations>=1),
 max_minutes integer NOT NULL CHECK(max_minutes>=1),
 max_tokens integer NOT NULL CHECK(max_tokens>=1),
 evaluator text CHECK(evaluator IS NULL OR length(evaluator)<=200),
 requester jsonb,
 last_run_id uuid,
 verdict jsonb,
 reason text CHECK(reason IS NULL OR length(reason)<=1000),
 cost real NOT NULL DEFAULT 0,
 created_at timestamptz NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
 updated_at timestamptz NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
 ended_at timestamptz
);
CREATE INDEX native_goals_session ON native_goals(session_id,created_at);
CREATE UNIQUE INDEX native_goals_open ON native_goals(session_id) WHERE state IN ('active','paused');
-- A loop (`/loop <interval|count> <instruction>`): the same instruction sent to the conversation again every `interval_ms` (0: as soon
-- as the previous one ended), `max_runs` times (NULL: until stopped or `expires_at`). A run of it waiting or working is never doubled.
CREATE TABLE native_loops (
 id uuid PRIMARY KEY,
 session_id uuid NOT NULL REFERENCES native_sessions(id),
 prompt text NOT NULL CHECK(length(prompt) BETWEEN 1 AND 4000),
 interval_ms integer NOT NULL CHECK(interval_ms>=0),
 max_runs integer CHECK(max_runs IS NULL OR max_runs>=1),
 runs integer NOT NULL DEFAULT 0 CHECK(runs>=0),
 state text NOT NULL DEFAULT 'active' CHECK(state IN ('active','done','stopped','expired')),
 requester jsonb,
 last_run_id uuid,
 next_at text,
 expires_at text,
 created_at timestamptz NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
 updated_at timestamptz NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX native_loops_due ON native_loops(state,next_at);
CREATE INDEX native_loops_session ON native_loops(session_id,created_at);
