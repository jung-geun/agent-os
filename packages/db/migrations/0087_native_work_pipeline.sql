-- aos:compat expand
-- Per-run deltas of durable todo items, kept with the conversation ledger and subject to its rewind semantics.
ALTER TABLE native_work_ledgers ADD COLUMN task_changes jsonb;
-- Facts needed after the event journal is compacted; no prompt, tool payload or external identity is copied.
ALTER TABLE native_sessions ADD COLUMN pipeline_foreign_ingress integer NOT NULL DEFAULT 0;
ALTER TABLE native_runs ADD COLUMN pipeline_owner_request integer NOT NULL DEFAULT 0;
ALTER TABLE native_runs ADD COLUMN pipeline_branch text;
ALTER TABLE native_runs ADD COLUMN pipeline_resumed_from text;
