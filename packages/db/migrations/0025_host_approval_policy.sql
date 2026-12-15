-- Owner-controlled host approval policy; no credential or browser decision is stored here.
CREATE TABLE host_operation_policy (
 singleton boolean NOT NULL PRIMARY KEY DEFAULT true CHECK(singleton),
 mode text NOT NULL DEFAULT 'security' CHECK(mode IN ('manual','security','automatic')),
 revision integer NOT NULL DEFAULT 1 CHECK(revision>0)
);
INSERT INTO host_operation_policy(singleton) VALUES(true);
CREATE TABLE agent_host_scopes (
 id uuid NOT NULL PRIMARY KEY DEFAULT (lower(hex(randomblob(4)))||'-'||lower(hex(randomblob(2)))||'-4'||substr(lower(hex(randomblob(2))),2)||'-'||substr('89ab',1+(abs(random())%4),1)||substr(lower(hex(randomblob(2))),2)||'-'||lower(hex(randomblob(6)))),
 actor jsonb NOT NULL,
 method text NOT NULL,
 path text NOT NULL,
 input_hash text NOT NULL CHECK((length(input_hash)=64 AND input_hash NOT GLOB '*[^a-f0-9]*')),
 approved_by text NOT NULL,
 created_at timestamptz NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
 expires_at timestamptz NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now','+15 minutes')),
 remaining integer NOT NULL DEFAULT 10 CHECK(remaining BETWEEN 0 AND 10),
 revoked_at timestamptz,
 CHECK(expires_at<=strftime('%Y-%m-%dT%H:%M:%fZ',created_at,'+15 minutes'))
);
CREATE INDEX agent_host_scopes_active ON agent_host_scopes(path) WHERE revoked_at IS NULL;
-- Computer lifecycle approvals authorize an exact agent retry, never owner credential replay.
-- The named CHECK already carries 0030_remote_hosts' 'ssh-retry' (SQLite cannot replace a CHECK constraint in place).
ALTER TABLE agent_host_approvals ADD COLUMN execution_kind text NOT NULL DEFAULT 'owner-replay' CONSTRAINT agent_host_approvals_execution_kind_check CHECK(execution_kind IN ('owner-replay','computer-retry','ssh-retry'));
ALTER TABLE agent_host_approvals ADD COLUMN binding_hash text CHECK(binding_hash IS NULL OR (length(binding_hash)=64 AND binding_hash NOT GLOB '*[^a-f0-9]*'));
ALTER TABLE agent_host_approvals ADD COLUMN request_hash text CHECK(request_hash IS NULL OR (length(request_hash)=64 AND request_hash NOT GLOB '*[^a-f0-9]*'));
ALTER TABLE agent_host_approvals ADD COLUMN consumed_at timestamptz;
ALTER TABLE agent_host_approvals ADD COLUMN policy_revision integer;
CREATE INDEX computer_approvals_pending ON agent_host_approvals(request_hash) WHERE execution_kind='computer-retry';
