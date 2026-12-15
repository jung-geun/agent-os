-- Owner-approved SSH hosts and agent-proposed remote connections. No password, passphrase, token or private key is stored here.
-- ssh_exec is a host-bridge adapter; every use is approved per request (never scope-eligible).
-- host_tools_adapter_check including 'ssh_exec' is declared in 0001_foundation.sql (SQLite cannot replace a CHECK in place).
-- SSH host records live in host_resources(kind='ssh'): alias, label, user, host, port, source and the pinned PUBLIC host key only.
CREATE UNIQUE INDEX host_resources_ssh_alias ON host_resources((configuration->>'alias')) WHERE kind='ssh' AND revoked_at IS NULL;
-- Main-agent ssh_exec approvals authorize one exact authenticated agent retry; they are never replayed with owner credentials.
-- agent_host_approvals_execution_kind_check including 'ssh-retry' is declared in 0025_host_approval_policy.sql.
CREATE INDEX ssh_approvals_pending ON agent_host_approvals(request_hash) WHERE execution_kind='ssh-retry';
-- A proposal references a server-derived candidate. The agent never supplies a destination or credential.
CREATE TABLE remote_connection_proposals (
 id uuid NOT NULL PRIMARY KEY,
 actor jsonb NOT NULL,
 source_connection uuid NOT NULL,
 candidate_kind text NOT NULL CHECK(candidate_kind IN ('local-openclaw','registered','ssh-host')),
 candidate_ref text NOT NULL CHECK(length(candidate_ref) BETWEEN 1 AND 64),
 type text NOT NULL CHECK(type IN ('openclaw','hermes')),
 endpoint text NOT NULL CHECK(length(endpoint) BETWEEN 1 AND 2048),
 name text NOT NULL CHECK(length(name) BETWEEN 1 AND 100),
 fingerprint text NOT NULL CHECK((length(fingerprint)=64 AND fingerprint NOT GLOB '*[^a-f0-9]*')),
 reason text CHECK(reason IS NULL OR length(reason)<=500),
 state text NOT NULL DEFAULT 'pending' CHECK(state IN ('pending','approved','rejected','expired','invalidated','failed')),
 created_at timestamptz NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
 expires_at timestamptz NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now','+30 minutes')),
 resolved_at timestamptz,
 resolved_by text,
 connection_id uuid,
 error text CHECK(error IS NULL OR length(error)<=1000),
 CHECK(expires_at<=strftime('%Y-%m-%dT%H:%M:%fZ',created_at,'+30 minutes')),
 CHECK(state='pending' OR resolved_at IS NOT NULL)
);
CREATE UNIQUE INDEX remote_connection_proposals_pending ON remote_connection_proposals(fingerprint) WHERE state='pending';
