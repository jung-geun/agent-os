-- aos:compat expand
-- The owner's web sidebar only. A NULL project suppresses the natural group; no row uses the workspace membership.
-- Never consulted for authorisation, resuming sessions, or choosing their workspace. Older Control ignores this table.
CREATE TABLE project_sidebar_groups (
 session_id uuid PRIMARY KEY REFERENCES native_sessions(id) ON DELETE CASCADE,
 project_id uuid REFERENCES projects(id) ON DELETE SET NULL
);
