-- aos:compat expand
-- The todo list a conversation's main run last wrote (apps/control/src/native-work-ledger.ts), one row per run that wrote one, so open
-- items outlive the run and the journal's retention. The newest row of a run that was not rewound is the conversation's list. A new
-- table only: an older Control never reads it.
CREATE TABLE native_work_ledgers (
 run_id uuid PRIMARY KEY REFERENCES native_runs(id) ON DELETE CASCADE,
 session_id uuid NOT NULL REFERENCES native_sessions(id) ON DELETE CASCADE,
 todos jsonb NOT NULL,
 updated_at timestamptz NOT NULL
);
CREATE INDEX native_work_ledgers_session ON native_work_ledgers(session_id,updated_at);
