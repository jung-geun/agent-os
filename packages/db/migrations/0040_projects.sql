-- Projects (docs/orchestrators.md §3, step O1): a long-lived unit of work led by its task orchestrator. The orchestrator is a resident
-- conversation: a main native session tied to the project (native_sessions.project_id), so its runs are ordinary main runs (queue,
-- steer, ask_user, compaction, resume after a restart). The project's model is its session's own model (connection_id/model, NULL:
-- orchestrator.tier). Archiving keeps the session, its history and the working directory; nothing here deletes the owner's data.
CREATE TABLE projects (
 id uuid PRIMARY KEY,
 slug text NOT NULL UNIQUE CHECK(length(slug) BETWEEN 3 AND 40),
 name text NOT NULL CHECK(length(name) BETWEEN 1 AND 80),
 charter text NOT NULL DEFAULT '' CHECK(length(charter)<=8192),
 work_dir text NOT NULL CHECK(length(work_dir) BETWEEN 1 AND 4096),
 repo text CHECK(repo IS NULL OR length(repo) BETWEEN 1 AND 500),
 vault_project text NOT NULL CHECK(length(vault_project) BETWEEN 1 AND 80),
 session_id uuid NOT NULL UNIQUE REFERENCES native_sessions(id),
 worker_tier text NOT NULL DEFAULT 'standard' CHECK(worker_tier IN ('light','standard','heavy')),
 max_workers integer NOT NULL DEFAULT 8 CHECK(max_workers BETWEEN 1 AND 8),
 access text NOT NULL DEFAULT 'managers' CHECK(access IN ('owner','managers','members')),
 state text NOT NULL DEFAULT 'active' CHECK(state IN ('active','paused','archived')),
 paused_reason text CHECK(paused_reason IS NULL OR paused_reason IN ('owner','error','budget')),
 status_md text NOT NULL DEFAULT '' CHECK(length(status_md)<=4096),
 created_by jsonb,
 created_at timestamptz NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
 updated_at timestamptz NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
 CHECK((state='paused') = (paused_reason IS NOT NULL))
);
CREATE INDEX projects_state ON projects(state,updated_at);
-- Work a main conversation handed to a project (`project assign`): the message went into the project's conversation as run_id.
CREATE TABLE project_assignments (
 id uuid PRIMARY KEY,
 project_id uuid NOT NULL REFERENCES projects(id),
 from_session uuid REFERENCES native_sessions(id),
 from_run uuid,
 run_id uuid,
 requester jsonb,
 message text NOT NULL CHECK(length(message) BETWEEN 1 AND 12000),
 priority text NOT NULL DEFAULT 'normal' CHECK(priority IN ('normal','high')),
 state text NOT NULL CHECK(state IN ('queued','working','done','failed','cancelled')),
 result_summary text,
 created_at timestamptz NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
 finished_at timestamptz
);
CREATE INDEX project_assignments_project ON project_assignments(project_id,created_at);
CREATE INDEX project_assignments_run ON project_assignments(run_id);
ALTER TABLE native_sessions ADD COLUMN project_id uuid REFERENCES projects(id);
CREATE INDEX native_sessions_project ON native_sessions(project_id) WHERE project_id IS NOT NULL;
