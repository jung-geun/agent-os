-- aos:compat expand
-- Shadow choice at the child's actual start. Outcomes live on the existing run, with the same retention.
CREATE TABLE model_arena_runs (
 run_id uuid PRIMARY KEY REFERENCES native_runs(id) ON DELETE CASCADE,
 kind text NOT NULL CHECK(kind IN ('light','code','design','web','writing')),
 approved_sha text,
 would_id text,
 would_effort text,
 actual_id text NOT NULL,
 actual_effort text,
 started_at timestamptz NOT NULL
);
