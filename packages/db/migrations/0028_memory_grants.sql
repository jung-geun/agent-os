-- Main-managed memory (LLM wiki). Sub-agents read only pages the owner or Main explicitly
-- links to them, and their writes become proposals that only the owner or Main promotes.
CREATE TABLE knowledge_grants (
  id uuid NOT NULL PRIMARY KEY DEFAULT (lower(hex(randomblob(4)))||'-'||lower(hex(randomblob(2)))||'-4'||substr(lower(hex(randomblob(2))),2)||'-'||substr('89ab',1+(abs(random())%4),1)||substr(lower(hex(randomblob(2))),2)||'-'||lower(hex(randomblob(6)))),
  vault_id uuid NOT NULL REFERENCES knowledge_vaults(id),
  grantor text NOT NULL,
  grantee_agent_id uuid NOT NULL REFERENCES agents(id),
  record_id text,
  path_prefix text,
  permissions text[] NOT NULL,
  expires_at timestamptz NOT NULL,
  revoked_at timestamptz,
  revoked_by text,
  created_at timestamptz NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  CHECK ((record_id IS NULL) <> (path_prefix IS NULL)),
  -- path_prefix ~ '^[^/].*/$' AND path_prefix !~ '(^|/)[.]{1,2}/'
  CHECK (path_prefix IS NULL OR (length(path_prefix) >= 2 AND substr(path_prefix,1,1) <> '/' AND substr(path_prefix,-1) = '/'
    AND NOT (('/' || path_prefix) GLOB '*/./*' OR ('/' || path_prefix) GLOB '*/../*'))),
  -- cardinality(permissions) BETWEEN 1 AND 2 AND permissions <@ ARRAY['read','propose'] (text[] is a JSON array of strings)
  CHECK (replace(replace(json(permissions),'"read"','X'),'"propose"','X') IN ('[X]','[X,X]')),
  CHECK (expires_at > created_at),
  CHECK ((revoked_at IS NULL) = (revoked_by IS NULL))
);
CREATE INDEX knowledge_grants_active ON knowledge_grants(grantee_agent_id, expires_at) WHERE revoked_at IS NULL;
-- Revocation is the only permitted change; the grant itself is an immutable audit record.
-- PostgreSQL fires same-event triggers alphabetically (identity, then revoke_once); SQLite fires the newest first, so the
-- revoke-once trigger is created before the identity trigger.
CREATE TRIGGER knowledge_grants_revoke_once BEFORE UPDATE ON knowledge_grants WHEN OLD.revoked_at IS NOT NULL BEGIN
  SELECT RAISE(ABORT,'23514: knowledge grant revocation is final');
END;
-- aos_identity_guard('revoked_at','revoked_by')
CREATE TRIGGER knowledge_grants_identity BEFORE UPDATE ON knowledge_grants BEGIN
  SELECT RAISE(ABORT,'23514: knowledge_grants operation identity is immutable')
  WHERE (NEW.id,NEW.vault_id,NEW.grantor,NEW.grantee_agent_id,NEW.record_id,NEW.path_prefix,NEW.permissions,NEW.expires_at,NEW.created_at)
    IS NOT (OLD.id,OLD.vault_id,OLD.grantor,OLD.grantee_agent_id,OLD.record_id,OLD.path_prefix,OLD.permissions,OLD.expires_at,OLD.created_at);
END;
CREATE TRIGGER knowledge_grants_no_delete BEFORE DELETE ON knowledge_grants BEGIN SELECT RAISE(ABORT,'23514: knowledge_grants is append-only'); END;

CREATE TABLE knowledge_proposals (
  id uuid NOT NULL PRIMARY KEY DEFAULT (lower(hex(randomblob(4)))||'-'||lower(hex(randomblob(2)))||'-4'||substr(lower(hex(randomblob(2))),2)||'-'||substr('89ab',1+(abs(random())%4),1)||substr(lower(hex(randomblob(2))),2)||'-'||lower(hex(randomblob(6)))),
  vault_id uuid NOT NULL REFERENCES knowledge_vaults(id),
  proposer text NOT NULL,
  proposer_agent_id uuid NOT NULL REFERENCES agents(id),
  grant_id uuid NOT NULL REFERENCES knowledge_grants(id),
  idempotency_key text NOT NULL,
  payload_hash text NOT NULL,
  kind text NOT NULL,
  target_record_id text,
  expected_revision text,
  replacement jsonb NOT NULL,
  source_session_id uuid REFERENCES sessions(id),
  source_run_id uuid REFERENCES runs(id),
  state text NOT NULL DEFAULT 'pending',
  attempt integer NOT NULL DEFAULT 0,
  operation_id uuid REFERENCES knowledge_operations(id),
  decided_by text,
  decided_at timestamptz,
  decision_reason text,
  error jsonb,
  created_at timestamptz NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at timestamptz NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  UNIQUE(proposer, idempotency_key),
  CHECK (kind IN ('record','revise','link')),
  CHECK (state IN ('pending','promoting','promoted','rejected')),
  CHECK ((length(payload_hash)=64 AND payload_hash NOT GLOB '*[^a-f0-9]*')),
  CHECK ((kind = 'revise') = (target_record_id IS NOT NULL AND expected_revision IS NOT NULL)),
  CHECK (expected_revision IS NULL OR (length(expected_revision)=64 AND expected_revision NOT GLOB '*[^a-f0-9]*')),
  CHECK (attempt >= 0),
  CHECK (state <> 'promoted' OR operation_id IS NOT NULL),
  CHECK ((state IN ('promoted','rejected')) = (decided_at IS NOT NULL AND decided_by IS NOT NULL)),
  CHECK (decision_reason IS NULL OR length(decision_reason) <= 2000)
);
CREATE INDEX knowledge_proposals_state ON knowledge_proposals(vault_id, state, created_at);
-- aos_identity_guard('state','attempt','operation_id','decided_by','decided_at','decision_reason','error','updated_at')
CREATE TRIGGER knowledge_proposals_identity BEFORE UPDATE ON knowledge_proposals BEGIN
  SELECT RAISE(ABORT,'23514: knowledge_proposals operation identity is immutable')
  WHERE (NEW.id,NEW.vault_id,NEW.proposer,NEW.proposer_agent_id,NEW.grant_id,NEW.idempotency_key,NEW.payload_hash,NEW.kind,NEW.target_record_id,NEW.expected_revision,NEW.replacement,NEW.source_session_id,NEW.source_run_id,NEW.created_at)
    IS NOT (OLD.id,OLD.vault_id,OLD.proposer,OLD.proposer_agent_id,OLD.grant_id,OLD.idempotency_key,OLD.payload_hash,OLD.kind,OLD.target_record_id,OLD.expected_revision,OLD.replacement,OLD.source_session_id,OLD.source_run_id,OLD.created_at);
END;
CREATE TRIGGER knowledge_proposals_no_delete BEFORE DELETE ON knowledge_proposals BEGIN SELECT RAISE(ABORT,'23514: knowledge_proposals is append-only'); END;
