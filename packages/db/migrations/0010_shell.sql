CREATE TABLE agent_principals (
 token_hash text NOT NULL PRIMARY KEY,
 actor jsonb NOT NULL,
 purpose text NOT NULL CHECK(purpose IN ('tools','screen')),
 expires_at timestamptz NOT NULL,
 revoked_at timestamptz,
 created_at timestamptz NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE TABLE shell_commands (
 id uuid NOT NULL PRIMARY KEY,
 actor jsonb NOT NULL,
 target_id uuid NOT NULL,
 target_connection uuid NOT NULL,
 kind text NOT NULL,
 args jsonb NOT NULL,
 invocation jsonb,
 state text NOT NULL DEFAULT 'pending' CHECK(state IN ('pending','applied','rejected','expired')),
 reason text,
 created_at timestamptz NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
 expires_at timestamptz NOT NULL,
 settled_at timestamptz
);
CREATE INDEX shell_commands_pending ON shell_commands(target_id) WHERE state='pending';
CREATE TABLE shell_states (
 target_id uuid NOT NULL PRIMARY KEY,
 kind text NOT NULL CHECK(kind IN ('owner','screen')),
 identity text NOT NULL,
 snapshot jsonb NOT NULL,
 updated_at timestamptz NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
-- Main has no subagent run FK: keep these approvals distinct from run-bound host tool approvals.
CREATE TABLE agent_host_approvals (
 id uuid NOT NULL PRIMARY KEY,
 actor jsonb NOT NULL,
 method text NOT NULL,
 path text NOT NULL,
 body jsonb NOT NULL,
 state text NOT NULL DEFAULT 'pending' CHECK(state IN ('pending','approved','denied','expired','failed')),
 created_at timestamptz NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
 expires_at timestamptz NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now','+15 minutes')),
 resolved_at timestamptz,
 resolved_by text,
 result_status integer
);
