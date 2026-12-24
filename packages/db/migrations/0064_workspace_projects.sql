-- aos:compat expand
-- Workspace project spine (docs/workspace-projects.md, packages/contracts/src/workspace-projects.ts). Only new tables: an older
-- Control never reads them, and nothing in `projects`, `native_sessions` or their history is changed, moved or merged.
--
-- A project (0040 `projects`) keeps its identity (projects.id); these tables say where it lives and who may reach it:
--  * project_workspaces: a folder on one machine (host_id + canonical root: the main git repository root, else the folder itself).
--    One row per (host, root). project_id is NULL only while a Control is creating the project for it (claim, taken over when stale).
--  * project_channel_groups / project_origins: chat channels authorised for a project. An origin's identity is its stable key
--    `<platform>:<connector>:<team>:<channel>` (ids only, never names); a channel serves one project at a time (revoked rows stay).
--  * project_sessions: conversations of a project other than its orchestrator's, with where they came from (a workspace or an
--    origin thread), the harness used last and their checkout (the workspace root, or a worktree of their own).
CREATE TABLE project_workspaces (
 id uuid PRIMARY KEY,
 project_id uuid REFERENCES projects(id) ON DELETE CASCADE,
 host_id text NOT NULL CHECK(length(host_id) BETWEEN 8 AND 80),
 host_label text CHECK(host_label IS NULL OR length(host_label)<=200),
 root text NOT NULL CHECK(length(root) BETWEEN 1 AND 4096),
 root_kind text NOT NULL CHECK(root_kind IN ('git','dir')),
 -- 1: the root was checked on the Control machine's own file system; 0: a path named by a client on another machine.
 on_control integer NOT NULL DEFAULT 0 CHECK(on_control IN (0,1)),
 claim text,
 created_at timestamptz NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
 last_used_at timestamptz NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
 UNIQUE(host_id,root)
);
CREATE INDEX project_workspaces_project ON project_workspaces(project_id);
CREATE TABLE project_channel_groups (
 id uuid PRIMARY KEY,
 project_id uuid NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
 name text NOT NULL CHECK(length(name) BETWEEN 1 AND 80),
 created_at timestamptz NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
 UNIQUE(project_id,name)
);
CREATE TABLE project_origins (
 id uuid PRIMARY KEY,
 project_id uuid NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
 group_id uuid NOT NULL REFERENCES project_channel_groups(id),
 platform text NOT NULL CHECK(platform IN ('discord','slack')),
 connector_id text NOT NULL CHECK(length(connector_id) BETWEEN 1 AND 40),
 team_id text NOT NULL CHECK(length(team_id) BETWEEN 1 AND 40),
 channel_id text NOT NULL CHECK(length(channel_id) BETWEEN 1 AND 40),
 stable_key text NOT NULL CHECK(length(stable_key) BETWEEN 7 AND 140),
 -- Display only; never used to find or merge anything.
 label text CHECK(label IS NULL OR length(label)<=200),
 visibility text NOT NULL DEFAULT 'origin' CHECK(visibility IN ('origin','group','project')),
 authorized_by jsonb,
 authorized_at timestamptz NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
 revoked_at timestamptz,
 legacy integer NOT NULL DEFAULT 0 CHECK(legacy IN (0,1)),
 UNIQUE(project_id,stable_key)
);
CREATE UNIQUE INDEX project_origins_active ON project_origins(stable_key) WHERE revoked_at IS NULL;
CREATE INDEX project_origins_group ON project_origins(group_id);
CREATE TABLE project_sessions (
 session_id uuid PRIMARY KEY REFERENCES native_sessions(id) ON DELETE CASCADE,
 project_id uuid NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
 workspace_id uuid REFERENCES project_workspaces(id),
 origin_id uuid REFERENCES project_origins(id),
 -- The thread of the origin this conversation is ('' : the channel itself); NULL for a workspace conversation.
 thread_id text CHECK(thread_id IS NULL OR length(thread_id)<=80),
 harness text CHECK(harness IS NULL OR length(harness) BETWEEN 1 AND 40),
 checkout text NOT NULL DEFAULT 'none' CHECK(checkout IN ('none','root','worktree')),
 worktree_path text CHECK(worktree_path IS NULL OR length(worktree_path)<=4096),
 worktree_branch text CHECK(worktree_branch IS NULL OR length(worktree_branch)<=200),
 worktree_state text CHECK(worktree_state IS NULL OR worktree_state IN ('planned','ready','failed')),
 -- The session holds its workspace's root until this time (renewed while a terminal is attached).
 lease_until timestamptz,
 -- A retried create with the same key returns the same conversation.
 create_key text CHECK(create_key IS NULL OR length(create_key) BETWEEN 8 AND 80),
 created_at timestamptz NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
 last_used_at timestamptz NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
 CHECK((origin_id IS NULL) = (thread_id IS NULL)),
 CHECK((checkout='worktree') = (worktree_path IS NOT NULL))
);
CREATE INDEX project_sessions_project ON project_sessions(project_id,last_used_at);
CREATE INDEX project_sessions_workspace ON project_sessions(workspace_id) WHERE workspace_id IS NOT NULL;
CREATE UNIQUE INDEX project_sessions_thread ON project_sessions(origin_id,thread_id) WHERE origin_id IS NOT NULL;
CREATE UNIQUE INDEX project_sessions_key ON project_sessions(project_id,create_key) WHERE create_key IS NOT NULL;
