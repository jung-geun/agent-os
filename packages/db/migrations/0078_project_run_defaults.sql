-- aos:compat expand
CREATE TABLE project_run_defaults (
 project_id uuid PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
 settings jsonb NOT NULL
);
-- A console conversation that received private project context can't be made public by switching a messenger channel onto it.
CREATE TABLE project_private_contexts (
 session_id uuid PRIMARY KEY REFERENCES native_sessions(id) ON DELETE CASCADE
);
