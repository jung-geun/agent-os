-- SQLite 3.53 (node:sqlite). Converted from the PostgreSQL 17 foundation; .qa/pg-migrations-original keeps the source.
-- Declared types keep PostgreSQL names so the facade decodes rows by StatementSync.columns() type.
-- Constraints that PostgreSQL added later with ALTER TABLE (which SQLite cannot express) are folded into the CREATE TABLE
-- statements below where the final schema is identical: 0002, 0006, 0008/0012/0014, 0013 (email nullable), 0027 (nullable caller), 0030.
-- Trigger errors carry the PostgreSQL SQLSTATE as a message prefix ('23514: ...'); the facade maps it to error.code.
-- No extensions: pgvector columns are float32 BLOBs (vector) and the pg_trgm GIN indexes are not recreated.

CREATE TABLE auth_user (
  id text NOT NULL PRIMARY KEY,
  name text NOT NULL,
  email text UNIQUE,
  email_verified boolean NOT NULL DEFAULT false,
  image text,
  created_at timestamptz NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at timestamptz NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

CREATE TABLE auth_session (
  id text NOT NULL PRIMARY KEY,
  expires_at timestamptz NOT NULL,
  token text NOT NULL UNIQUE,
  created_at timestamptz NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at timestamptz NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  ip_address text,
  user_agent text,
  user_id text NOT NULL REFERENCES auth_user(id) ON DELETE CASCADE
);

CREATE TABLE auth_account (
  id text NOT NULL PRIMARY KEY,
  account_id text NOT NULL,
  provider_id text NOT NULL,
  user_id text NOT NULL REFERENCES auth_user(id) ON DELETE CASCADE,
  access_token text,
  refresh_token text,
  id_token text,
  access_token_expires_at timestamptz,
  refresh_token_expires_at timestamptz,
  scope text,
  password text,
  created_at timestamptz NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at timestamptz NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  UNIQUE(provider_id, account_id)
);

CREATE TABLE auth_verification (
  id text NOT NULL PRIMARY KEY,
  identifier text NOT NULL,
  value text NOT NULL,
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at timestamptz NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

CREATE TABLE auth_jwks (
  id text NOT NULL PRIMARY KEY,
  public_key text NOT NULL,
  private_key text NOT NULL,
  created_at timestamptz NOT NULL,
  expires_at timestamptz,
  alg text,
  crv text
);

CREATE TABLE auth_oauth_client (
  id text NOT NULL PRIMARY KEY,
  client_id text NOT NULL UNIQUE,
  client_secret text,
  client_discovery_id text,
  disabled boolean DEFAULT false,
  skip_consent boolean,
  enable_end_session boolean,
  subject_type text,
  scopes text[],
  client_credentials_scopes text[] DEFAULT '[]',
  user_id text REFERENCES auth_user(id),
  created_at timestamptz,
  updated_at timestamptz,
  name text,
  uri text,
  icon text,
  contacts text[],
  tos text,
  policy text,
  software_id text,
  software_version text,
  software_statement text,
  redirect_uris text[] NOT NULL,
  post_logout_redirect_uris text[],
  backchannel_logout_uri text,
  backchannel_logout_session_required boolean,
  token_endpoint_auth_method text,
  application_type text,
  jwks text,
  jwks_uri text,
  grant_types text[],
  response_types text[],
  require_pkce boolean,
  dpop_bound_access_tokens boolean DEFAULT false,
  reference_id text,
  metadata jsonb
);

CREATE TABLE auth_oauth_resource (
  id text NOT NULL PRIMARY KEY,
  identifier text NOT NULL UNIQUE,
  name text NOT NULL,
  access_token_ttl integer,
  refresh_token_ttl integer,
  signing_algorithm text,
  signing_key_id text,
  allowed_scopes text[],
  custom_claims jsonb,
  dpop_bound_access_tokens_required boolean DEFAULT false,
  disabled boolean DEFAULT false,
  created_at timestamptz,
  updated_at timestamptz,
  policy_version integer DEFAULT 1,
  metadata jsonb
);

CREATE TABLE auth_oauth_client_resource (
  id text NOT NULL PRIMARY KEY,
  client_id text NOT NULL REFERENCES auth_oauth_client(client_id) ON DELETE CASCADE,
  resource_id text NOT NULL REFERENCES auth_oauth_resource(identifier) ON DELETE CASCADE,
  metadata jsonb,
  created_at timestamptz,
  UNIQUE(client_id, resource_id)
);

CREATE TABLE auth_oauth_refresh_token (
  id text NOT NULL PRIMARY KEY,
  token text NOT NULL UNIQUE,
  client_id text NOT NULL REFERENCES auth_oauth_client(client_id),
  session_id text REFERENCES auth_session(id) ON DELETE SET NULL,
  user_id text NOT NULL REFERENCES auth_user(id),
  reference_id text,
  authorization_code_id text,
  resources text[],
  requested_user_info_claims text[],
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL,
  revoked timestamptz,
  rotated_at timestamptz,
  rotation_replay_response text,
  rotation_replay_expires_at timestamptz,
  auth_time timestamptz,
  confirmation jsonb,
  scopes text[] NOT NULL
);

CREATE TABLE auth_oauth_access_token (
  id text NOT NULL PRIMARY KEY,
  token text NOT NULL UNIQUE,
  client_id text NOT NULL REFERENCES auth_oauth_client(client_id),
  session_id text REFERENCES auth_session(id) ON DELETE SET NULL,
  user_id text REFERENCES auth_user(id),
  reference_id text,
  authorization_code_id text,
  resources text[],
  requested_user_info_claims text[],
  refresh_id text REFERENCES auth_oauth_refresh_token(id),
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL,
  revoked timestamptz,
  confirmation jsonb,
  scopes text[] NOT NULL
);

CREATE TABLE auth_oauth_consent (
  id text NOT NULL PRIMARY KEY,
  client_id text NOT NULL REFERENCES auth_oauth_client(client_id),
  user_id text REFERENCES auth_user(id),
  reference_id text,
  resources text[],
  requested_user_info_claims text[],
  scopes text[] NOT NULL,
  created_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL
);

CREATE TABLE auth_oauth_client_assertion (
  id text NOT NULL PRIMARY KEY,
  expires_at timestamptz NOT NULL
);

CREATE TABLE owner_settings (
  singleton boolean NOT NULL PRIMARY KEY DEFAULT true,
  user_id text UNIQUE REFERENCES auth_user(id),
  setup_complete boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at timestamptz NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  CHECK(singleton)
);

CREATE TABLE settings (
  key text NOT NULL PRIMARY KEY,
  value jsonb NOT NULL,
  revision bigint NOT NULL DEFAULT 1,
  updated_at timestamptz NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  CHECK(revision > 0)
);

CREATE TABLE provider_bindings (
  id uuid NOT NULL PRIMARY KEY DEFAULT (lower(hex(randomblob(4)))||'-'||lower(hex(randomblob(2)))||'-4'||substr(lower(hex(randomblob(2))),2)||'-'||substr('89ab',1+(abs(random())%4),1)||substr(lower(hex(randomblob(2))),2)||'-'||lower(hex(randomblob(6)))),
  name text NOT NULL UNIQUE,
  provider text NOT NULL,
  endpoint text NOT NULL,
  credential_ref text NOT NULL,
  profile_hash text,
  state text NOT NULL DEFAULT 'unconfigured',
  last_error jsonb,
  revision bigint NOT NULL DEFAULT 1,
  created_at timestamptz NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at timestamptz NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  CHECK(state IN ('unconfigured','ready','error','disabled')),
  CHECK(revision > 0)
);

CREATE TABLE model_bindings (
  id uuid NOT NULL PRIMARY KEY DEFAULT (lower(hex(randomblob(4)))||'-'||lower(hex(randomblob(2)))||'-4'||substr(lower(hex(randomblob(2))),2)||'-'||substr('89ab',1+(abs(random())%4),1)||substr(lower(hex(randomblob(2))),2)||'-'||lower(hex(randomblob(6)))),
  provider_binding_id uuid NOT NULL REFERENCES provider_bindings(id),
  model_id text NOT NULL,
  capabilities jsonb NOT NULL DEFAULT '{}',
  state text NOT NULL DEFAULT 'unavailable',
  verified_at timestamptz,
  UNIQUE(provider_binding_id,model_id),
  CHECK(state IN ('available','unavailable','disabled'))
);

CREATE TABLE agents (
  id uuid NOT NULL PRIMARY KEY DEFAULT (lower(hex(randomblob(4)))||'-'||lower(hex(randomblob(2)))||'-4'||substr(lower(hex(randomblob(2))),2)||'-'||substr('89ab',1+(abs(random())%4),1)||substr(lower(hex(randomblob(2))),2)||'-'||lower(hex(randomblob(6)))),
  name text NOT NULL,
  harness text NOT NULL,
  profile_version integer NOT NULL,
  is_orchestrator boolean NOT NULL DEFAULT false,
  retention text NOT NULL DEFAULT 'persistent',
  workspace_id uuid NOT NULL,
  sandbox_id uuid,
  active_run_id uuid,
  lease_epoch bigint NOT NULL DEFAULT 0,
  lifecycle text NOT NULL DEFAULT 'active',
  owner_root_run_id uuid,
  created_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at timestamptz NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  CHECK(harness IN ('pi','claude','codex')),
  CHECK(retention IN ('persistent','ephemeral')),
  CHECK(lifecycle IN ('active','draining','deleting','archived')),
  CHECK(profile_version > 0 AND lease_epoch >= 0),
  UNIQUE(id,workspace_id),
  UNIQUE(id,sandbox_id),
  CONSTRAINT agents_profile_fk FOREIGN KEY(id,profile_version) REFERENCES agent_versions(agent_id,version) DEFERRABLE INITIALLY DEFERRED,
  CONSTRAINT agents_workspace_fk FOREIGN KEY(id,workspace_id) REFERENCES workspaces(agent_id,id) DEFERRABLE INITIALLY DEFERRED,
  CONSTRAINT agents_sandbox_fk FOREIGN KEY(id,sandbox_id) REFERENCES sandboxes(agent_id,id) DEFERRABLE INITIALLY DEFERRED,
  CONSTRAINT agents_active_run_fk FOREIGN KEY(active_run_id,id) REFERENCES runs(id,agent_id) DEFERRABLE INITIALLY DEFERRED,
  CONSTRAINT agents_owner_root_fk FOREIGN KEY(owner_root_run_id) REFERENCES runs(id) DEFERRABLE INITIALLY DEFERRED,
  -- 0006_native_main_agent
  CONSTRAINT agents_subagents_only CHECK (NOT is_orchestrator)
);

CREATE TABLE agent_versions (
  agent_id uuid NOT NULL REFERENCES agents(id),
  version integer NOT NULL,
  profile jsonb NOT NULL,
  profile_hash text NOT NULL,
  created_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  PRIMARY KEY(agent_id,version),
  CHECK(version > 0),
  CHECK((length(profile_hash)=64 AND profile_hash NOT GLOB '*[^a-f0-9]*')),
  CHECK(json_type(profile) = 'object'),
  CHECK(profile->>'harness' IN ('pi','claude','codex')),
  UNIQUE(agent_id,version,profile_hash)
);

CREATE TABLE workspaces (
  id uuid NOT NULL PRIMARY KEY DEFAULT (lower(hex(randomblob(4)))||'-'||lower(hex(randomblob(2)))||'-4'||substr(lower(hex(randomblob(2))),2)||'-'||substr('89ab',1+(abs(random())%4),1)||substr(lower(hex(randomblob(2))),2)||'-'||lower(hex(randomblob(6)))),
  agent_id uuid NOT NULL UNIQUE REFERENCES agents(id) DEFERRABLE INITIALLY DEFERRED,
  volume_name text NOT NULL UNIQUE,
  library_volume_name text NOT NULL UNIQUE,
  state text NOT NULL DEFAULT 'retained',
  created_at timestamptz NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  deleted_at timestamptz,
  UNIQUE(agent_id,id),
  CHECK(volume_name = 'agent-os-' || agent_id),
  CHECK(state IN ('retained','deleting','deleted'))
);

CREATE TABLE sandboxes (
  id uuid NOT NULL PRIMARY KEY DEFAULT (lower(hex(randomblob(4)))||'-'||lower(hex(randomblob(2)))||'-4'||substr(lower(hex(randomblob(2))),2)||'-'||substr('89ab',1+(abs(random())%4),1)||substr(lower(hex(randomblob(2))),2)||'-'||lower(hex(randomblob(6)))),
  agent_id uuid NOT NULL REFERENCES agents(id),
  workspace_id uuid NOT NULL REFERENCES workspaces(id),
  openshell_workspace text NOT NULL DEFAULT 'default',
  name text NOT NULL UNIQUE,
  upstream_id text UNIQUE,
  image_digest text NOT NULL,
  policy_version bigint NOT NULL,
  applied_policy_revision text,
  generation integer NOT NULL DEFAULT 1,
  desired_state text NOT NULL DEFAULT 'stopped',
  observed_state text NOT NULL DEFAULT 'pending',
  last_error jsonb,
  runner_credential_ref text,
  runner_ack_seq bigint NOT NULL DEFAULT -1,
  last_heartbeat_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at timestamptz NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  UNIQUE(agent_id,id),
  UNIQUE(id,generation),
  FOREIGN KEY(agent_id,workspace_id) REFERENCES workspaces(agent_id,id),
  CHECK(openshell_workspace = 'default'),
  -- 0002_local_image_identity: a local image ID (sha256:...) or a registry RepoDigest (...@sha256:...).
  CONSTRAINT sandboxes_image_digest_check CHECK((length(image_digest)=71 AND substr(image_digest,1,7)='sha256:' AND substr(image_digest,8) NOT GLOB '*[^a-f0-9]*') OR (length(image_digest)>=72 AND substr(image_digest,-72,8)='@sha256:' AND substr(image_digest,-64) NOT GLOB '*[^a-f0-9]*')),
  CHECK(generation > 0 AND policy_version > 0 AND runner_ack_seq >= -1),
  CHECK(desired_state IN ('running','stopped','deleted')),
  CHECK(observed_state IN ('pending','provisioning','running','stopped','deleting','deleted','error','reconciling'))
);

CREATE TABLE sessions (
  id uuid NOT NULL PRIMARY KEY DEFAULT (lower(hex(randomblob(4)))||'-'||lower(hex(randomblob(2)))||'-4'||substr(lower(hex(randomblob(2))),2)||'-'||substr('89ab',1+(abs(random())%4),1)||substr(lower(hex(randomblob(2))),2)||'-'||lower(hex(randomblob(6)))),
  agent_id uuid NOT NULL REFERENCES agents(id),
  profile_version integer NOT NULL,
  harness text NOT NULL,
  native_session_id text,
  native_state_path text,
  state text NOT NULL DEFAULT 'open',
  created_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  closed_at timestamptz,
  UNIQUE(id,agent_id),
  FOREIGN KEY(agent_id,profile_version) REFERENCES agent_versions(agent_id,version),
  CHECK(harness IN ('pi','claude','codex')),
  CHECK(state IN ('open','closed')),
  CHECK((state = 'closed') = (closed_at IS NOT NULL))
);

CREATE TABLE runs (
  id uuid NOT NULL PRIMARY KEY DEFAULT (lower(hex(randomblob(4)))||'-'||lower(hex(randomblob(2)))||'-4'||substr(lower(hex(randomblob(2))),2)||'-'||substr('89ab',1+(abs(random())%4),1)||substr(lower(hex(randomblob(2))),2)||'-'||lower(hex(randomblob(6)))),
  session_id uuid NOT NULL REFERENCES sessions(id),
  agent_id uuid NOT NULL REFERENCES agents(id),
  parent_run_id uuid,
  root_run_id uuid NOT NULL,
  retry_of uuid,
  -- GENERATED ALWAYS AS IDENTITY: assigned max+1 by runs_accepted_seq (runs are never deleted); never NULL after INSERT.
  accepted_seq bigint UNIQUE,
  principal_id text NOT NULL,
  idempotency_key text NOT NULL,
  payload_hash text NOT NULL,
  input jsonb NOT NULL,
  state text NOT NULL DEFAULT 'queued',
  lease_epoch bigint NOT NULL DEFAULT 0,
  limits jsonb NOT NULL,
  result jsonb,
  error jsonb,
  cancellation_requested_at timestamptz,
  started_at timestamptz,
  completed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  UNIQUE(principal_id,idempotency_key),
  UNIQUE(id,agent_id),
  UNIQUE(id,session_id,agent_id),
  CONSTRAINT runs_session_identity UNIQUE(id,session_id),
  FOREIGN KEY(session_id,agent_id) REFERENCES sessions(id,agent_id),
  FOREIGN KEY(parent_run_id) REFERENCES runs(id) DEFERRABLE INITIALLY DEFERRED,
  FOREIGN KEY(root_run_id) REFERENCES runs(id) DEFERRABLE INITIALLY DEFERRED,
  FOREIGN KEY(retry_of) REFERENCES runs(id),
  CHECK(state IN ('queued','provisioning','running','waiting_child','waiting_approval','cancelling','succeeded','failed','cancelled','interrupted')),
  CHECK(parent_run_id IS NOT id AND retry_of IS NOT id),
  CHECK((length(payload_hash)=64 AND payload_hash NOT GLOB '*[^a-f0-9]*')),
  CHECK(lease_epoch >= 0),
  CHECK((state IN ('succeeded','failed','cancelled','interrupted')) = (completed_at IS NOT NULL))
);

CREATE TABLE agent_access (
  id uuid NOT NULL PRIMARY KEY DEFAULT (lower(hex(randomblob(4)))||'-'||lower(hex(randomblob(2)))||'-4'||substr(lower(hex(randomblob(2))),2)||'-'||substr('89ab',1+(abs(random())%4),1)||substr(lower(hex(randomblob(2))),2)||'-'||lower(hex(randomblob(6)))),
  agent_id uuid NOT NULL REFERENCES agents(id),
  principal_id text NOT NULL,
  permissions text[] NOT NULL,
  prefixes text[] NOT NULL DEFAULT '[]',
  source_run_id uuid REFERENCES runs(id),
  created_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  revoked_at timestamptz
);

CREATE TABLE session_grants (
  id uuid NOT NULL PRIMARY KEY DEFAULT (lower(hex(randomblob(4)))||'-'||lower(hex(randomblob(2)))||'-4'||substr(lower(hex(randomblob(2))),2)||'-'||substr('89ab',1+(abs(random())%4),1)||substr(lower(hex(randomblob(2))),2)||'-'||lower(hex(randomblob(6)))),
  session_id uuid NOT NULL REFERENCES sessions(id),
  principal_id text NOT NULL,
  permissions text[] NOT NULL,
  source_run_id uuid REFERENCES runs(id),
  created_at timestamptz NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  revoked_at timestamptz
);

CREATE TABLE idempotency (
  principal_id text NOT NULL,
  key text NOT NULL,
  payload_hash text NOT NULL,
  resource_type text NOT NULL,
  resource_id text NOT NULL,
  response jsonb,
  created_at timestamptz NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  PRIMARY KEY(principal_id,key),
  CHECK((length(payload_hash)=64 AND payload_hash NOT GLOB '*[^a-f0-9]*')),
  CHECK(length(key) BETWEEN 1 AND 200)
);

CREATE TABLE scheduler_limits (
  singleton boolean NOT NULL PRIMARY KEY DEFAULT true,
  max_runs integer NOT NULL DEFAULT 4,
  max_sandboxes integer NOT NULL DEFAULT 4,
  max_tree_depth integer NOT NULL DEFAULT 4,
  max_root_children integer NOT NULL DEFAULT 8,
  agent_cpu_millicores integer NOT NULL DEFAULT 2000,
  agent_memory_bytes bigint NOT NULL DEFAULT 2147483648,
  revision bigint NOT NULL DEFAULT 1,
  CHECK(singleton),
  CHECK(max_runs > 0 AND max_sandboxes > 0 AND max_tree_depth > 0 AND max_root_children > 0 AND agent_cpu_millicores > 0 AND agent_memory_bytes > 0 AND revision > 0)
);

CREATE TABLE queue_reservations (
  id uuid NOT NULL PRIMARY KEY DEFAULT (lower(hex(randomblob(4)))||'-'||lower(hex(randomblob(2)))||'-4'||substr(lower(hex(randomblob(2))),2)||'-'||substr('89ab',1+(abs(random())%4),1)||substr(lower(hex(randomblob(2))),2)||'-'||lower(hex(randomblob(6)))),
  run_id uuid NOT NULL REFERENCES runs(id),
  agent_id uuid NOT NULL REFERENCES agents(id),
  kind text NOT NULL,
  reserved_by_run_id uuid REFERENCES runs(id),
  state text NOT NULL DEFAULT 'held',
  created_at timestamptz NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  released_at timestamptz,
  CHECK(kind IN ('run','sandbox','progress')),
  CHECK(state IN ('held','released')),
  CHECK((state = 'released') = (released_at IS NOT NULL)),
  CONSTRAINT queue_reservations_run_agent FOREIGN KEY(run_id,agent_id) REFERENCES runs(id,agent_id)
);

CREATE TABLE delegations (
  id uuid NOT NULL PRIMARY KEY DEFAULT (lower(hex(randomblob(4)))||'-'||lower(hex(randomblob(2)))||'-4'||substr(lower(hex(randomblob(2))),2)||'-'||substr('89ab',1+(abs(random())%4),1)||substr(lower(hex(randomblob(2))),2)||'-'||lower(hex(randomblob(6)))),
  -- 0027_subagent_spawn: caller columns are nullable (a main actor may be the creator).
  caller_run_id uuid REFERENCES runs(id),
  caller_session_id uuid REFERENCES sessions(id),
  target_run_id uuid NOT NULL REFERENCES runs(id),
  target_session_id uuid NOT NULL REFERENCES sessions(id),
  permissions text[] NOT NULL,
  context_refs jsonb NOT NULL DEFAULT '[]',
  created_agent boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  UNIQUE(caller_run_id,target_run_id),
  CHECK(caller_run_id <> target_run_id),
  CONSTRAINT delegations_caller_session FOREIGN KEY(caller_run_id,caller_session_id) REFERENCES runs(id,session_id),
  CONSTRAINT delegations_target_session FOREIGN KEY(target_run_id,target_session_id) REFERENCES runs(id,session_id)
);

CREATE TABLE wait_edges (
  caller_run_id uuid NOT NULL REFERENCES runs(id),
  target_run_id uuid NOT NULL REFERENCES runs(id),
  kind text NOT NULL,
  expires_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  PRIMARY KEY(caller_run_id,target_run_id,kind),
  CHECK(caller_run_id <> target_run_id),
  CHECK(kind IN ('explicit','fifo','active'))
);

CREATE TABLE event_counter (
  singleton boolean NOT NULL PRIMARY KEY DEFAULT true,
  value bigint NOT NULL DEFAULT 0,
  CHECK(singleton),
  CHECK(value >= 0)
);

CREATE TABLE events (
  seq bigint NOT NULL PRIMARY KEY,
  run_id uuid REFERENCES runs(id),
  agent_id uuid REFERENCES agents(id),
  session_id uuid REFERENCES sessions(id),
  sandbox_id uuid REFERENCES sandboxes(id),
  generation integer,
  source_seq bigint,
  type text NOT NULL,
  payload jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  UNIQUE(sandbox_id,generation,run_id,source_seq),
  CHECK(seq > 0),
  CHECK(source_seq IS NULL OR (source_seq >= 0 AND sandbox_id IS NOT NULL AND generation > 0 AND run_id IS NOT NULL)),
  FOREIGN KEY(run_id,session_id,agent_id) REFERENCES runs(id,session_id,agent_id)
);

CREATE TABLE messages (
  id uuid NOT NULL PRIMARY KEY DEFAULT (lower(hex(randomblob(4)))||'-'||lower(hex(randomblob(2)))||'-4'||substr(lower(hex(randomblob(2))),2)||'-'||substr('89ab',1+(abs(random())%4),1)||substr(lower(hex(randomblob(2))),2)||'-'||lower(hex(randomblob(6)))),
  run_id uuid NOT NULL REFERENCES runs(id),
  agent_id uuid NOT NULL REFERENCES agents(id),
  session_id uuid NOT NULL REFERENCES sessions(id),
  event_seq bigint NOT NULL REFERENCES events(seq),
  role text NOT NULL,
  content jsonb NOT NULL,
  is_final boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  FOREIGN KEY(run_id,session_id,agent_id) REFERENCES runs(id,session_id,agent_id),
  CHECK(role IN ('user','assistant','tool','system'))
);

CREATE TABLE tool_calls (
  id uuid NOT NULL PRIMARY KEY DEFAULT (lower(hex(randomblob(4)))||'-'||lower(hex(randomblob(2)))||'-4'||substr(lower(hex(randomblob(2))),2)||'-'||substr('89ab',1+(abs(random())%4),1)||substr(lower(hex(randomblob(2))),2)||'-'||lower(hex(randomblob(6)))),
  run_id uuid NOT NULL REFERENCES runs(id),
  agent_id uuid NOT NULL REFERENCES agents(id),
  session_id uuid NOT NULL REFERENCES sessions(id),
  event_seq bigint NOT NULL REFERENCES events(seq),
  native_call_id text NOT NULL,
  name text NOT NULL,
  location text NOT NULL,
  input jsonb NOT NULL,
  result jsonb,
  state text NOT NULL,
  native_helper boolean NOT NULL DEFAULT false,
  started_at timestamptz NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  completed_at timestamptz,
  UNIQUE(run_id,native_call_id),
  FOREIGN KEY(run_id,session_id,agent_id) REFERENCES runs(id,session_id,agent_id),
  CHECK(location IN ('sandbox','host','remote')),
  CHECK(state IN ('running','waiting_child','waiting_approval','succeeded','failed','cancelled','interrupted'))
);

CREATE TABLE artifacts (
  id uuid NOT NULL PRIMARY KEY DEFAULT (lower(hex(randomblob(4)))||'-'||lower(hex(randomblob(2)))||'-4'||substr(lower(hex(randomblob(2))),2)||'-'||substr('89ab',1+(abs(random())%4),1)||substr(lower(hex(randomblob(2))),2)||'-'||lower(hex(randomblob(6)))),
  run_id uuid NOT NULL REFERENCES runs(id),
  agent_id uuid NOT NULL REFERENCES agents(id),
  session_id uuid NOT NULL REFERENCES sessions(id),
  event_seq bigint REFERENCES events(seq),
  opaque_runner_id text NOT NULL,
  sha256 text NOT NULL,
  media_type text NOT NULL,
  size_bytes bigint NOT NULL,
  storage_path text,
  state text NOT NULL DEFAULT 'pending',
  created_at timestamptz NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  stored_at timestamptz,
  UNIQUE(run_id,opaque_runner_id),
  FOREIGN KEY(run_id,session_id,agent_id) REFERENCES runs(id,session_id,agent_id),
  CHECK((length(sha256)=64 AND sha256 NOT GLOB '*[^a-f0-9]*')),
  CHECK(size_bytes >= 0),
  CHECK(state IN ('pending','stored','failed')),
  CHECK(state <> 'stored' OR (storage_path IS NOT NULL AND stored_at IS NOT NULL))
);

CREATE TABLE terminals (
  id uuid NOT NULL PRIMARY KEY DEFAULT (lower(hex(randomblob(4)))||'-'||lower(hex(randomblob(2)))||'-4'||substr(lower(hex(randomblob(2))),2)||'-'||substr('89ab',1+(abs(random())%4),1)||substr(lower(hex(randomblob(2))),2)||'-'||lower(hex(randomblob(6)))),
  agent_id uuid NOT NULL REFERENCES agents(id),
  sandbox_id uuid NOT NULL REFERENCES sandboxes(id),
  generation integer NOT NULL,
  owner_run_id uuid REFERENCES runs(id),
  created_by text NOT NULL,
  tmux_session text NOT NULL UNIQUE,
  cols integer NOT NULL,
  rows integer NOT NULL,
  state text NOT NULL DEFAULT 'opening',
  created_at timestamptz NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  closed_at timestamptz,
  FOREIGN KEY(agent_id,sandbox_id) REFERENCES sandboxes(agent_id,id),
  FOREIGN KEY(owner_run_id,agent_id) REFERENCES runs(id,agent_id),
  CHECK(generation > 0 AND cols BETWEEN 10 AND 500 AND rows BETWEEN 2 AND 200),
  CHECK(state IN ('opening','open','closed','lost','error'))
);

CREATE TABLE terminal_commands (
  id uuid NOT NULL PRIMARY KEY DEFAULT (lower(hex(randomblob(4)))||'-'||lower(hex(randomblob(2)))||'-4'||substr(lower(hex(randomblob(2))),2)||'-'||substr('89ab',1+(abs(random())%4),1)||substr(lower(hex(randomblob(2))),2)||'-'||lower(hex(randomblob(6)))),
  terminal_id uuid NOT NULL REFERENCES terminals(id),
  run_id uuid REFERENCES runs(id),
  command text NOT NULL,
  cwd text NOT NULL,
  exit_code integer,
  output text,
  output_truncated boolean NOT NULL DEFAULT false,
  state text NOT NULL,
  started_at timestamptz NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  completed_at timestamptz,
  CHECK(state IN ('running','succeeded','failed','cancelled','interrupted'))
);

CREATE TABLE resources (
  id uuid NOT NULL PRIMARY KEY DEFAULT (lower(hex(randomblob(4)))||'-'||lower(hex(randomblob(2)))||'-4'||substr(lower(hex(randomblob(2))),2)||'-'||substr('89ab',1+(abs(random())%4),1)||substr(lower(hex(randomblob(2))),2)||'-'||lower(hex(randomblob(6)))),
  kind text NOT NULL,
  name text NOT NULL,
  created_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  CHECK(kind IN ('tool','skill','prompt','agent_template')),
  UNIQUE(kind,name),
  UNIQUE(id,kind)
);

CREATE TABLE resource_versions (
  resource_id uuid NOT NULL REFERENCES resources(id),
  content_hash text NOT NULL,
  kind text NOT NULL,
  version integer NOT NULL,
  path text NOT NULL,
  content text NOT NULL,
  schema jsonb,
  location text,
  required_permissions text[] NOT NULL DEFAULT '[]',
  metadata jsonb NOT NULL DEFAULT '{}',
  created_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  PRIMARY KEY(resource_id,content_hash),
  UNIQUE(resource_id,version),
  FOREIGN KEY(resource_id,kind) REFERENCES resources(id,kind),
  CHECK((length(content_hash)=64 AND content_hash NOT GLOB '*[^a-f0-9]*')),
  CHECK(version > 0),
  CHECK(location IS NULL OR location IN ('sandbox','host','remote'))
);

CREATE TABLE agent_bindings (
  agent_id uuid NOT NULL,
  profile_version integer NOT NULL,
  resource_id uuid NOT NULL,
  content_hash text NOT NULL,
  kind text NOT NULL,
  permissions text[] NOT NULL DEFAULT '[]',
  PRIMARY KEY(agent_id,profile_version,resource_id),
  FOREIGN KEY(agent_id,profile_version) REFERENCES agent_versions(agent_id,version),
  FOREIGN KEY(resource_id,content_hash) REFERENCES resource_versions(resource_id,content_hash),
  FOREIGN KEY(resource_id,kind) REFERENCES resources(id,kind)
);

CREATE TABLE library_snapshots (
  id uuid NOT NULL PRIMARY KEY DEFAULT (lower(hex(randomblob(4)))||'-'||lower(hex(randomblob(2)))||'-4'||substr(lower(hex(randomblob(2))),2)||'-'||substr('89ab',1+(abs(random())%4),1)||substr(lower(hex(randomblob(2))),2)||'-'||lower(hex(randomblob(6)))),
  agent_id uuid NOT NULL,
  profile_version integer NOT NULL,
  profile_hash text NOT NULL,
  volume_name text NOT NULL,
  path text NOT NULL,
  state text NOT NULL DEFAULT 'pending',
  published_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  UNIQUE(agent_id,profile_version),
  FOREIGN KEY(agent_id,profile_version,profile_hash) REFERENCES agent_versions(agent_id,version,profile_hash),
  CHECK(state IN ('pending','published','failed'))
);

CREATE TABLE host_tools (
  id text NOT NULL,
  version text NOT NULL,
  content_hash text NOT NULL,
  input_schema jsonb NOT NULL,
  resource_kind text NOT NULL,
  required_grant text NOT NULL,
  timeout_ms integer NOT NULL,
  max_output_bytes integer NOT NULL,
  adapter text NOT NULL,
  created_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  PRIMARY KEY(id,version),
  CHECK((length(content_hash)=64 AND content_hash NOT GLOB '*[^a-f0-9]*')),
  CHECK(timeout_ms > 0 AND max_output_bytes > 0),
  -- 0030_remote_hosts adds ssh_exec.
  CONSTRAINT host_tools_adapter_check CHECK(adapter IN ('xcode_build','xcode_test','applescript_run','browser_navigate','browser_snapshot','browser_click','browser_fill','artifact_import','ssh_exec'))
);

CREATE TABLE host_resources (
  id uuid NOT NULL PRIMARY KEY DEFAULT (lower(hex(randomblob(4)))||'-'||lower(hex(randomblob(2)))||'-4'||substr(lower(hex(randomblob(2))),2)||'-'||substr('89ab',1+(abs(random())%4),1)||substr(lower(hex(randomblob(2))),2)||'-'||lower(hex(randomblob(6)))),
  kind text NOT NULL,
  name text NOT NULL,
  configuration jsonb NOT NULL,
  revision bigint NOT NULL DEFAULT 1,
  content_hash text NOT NULL,
  created_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  revoked_at timestamptz,
  CHECK(revision > 0),
  CHECK((length(content_hash)=64 AND content_hash NOT GLOB '*[^a-f0-9]*'))
);

CREATE TABLE host_grants (
  id uuid NOT NULL PRIMARY KEY DEFAULT (lower(hex(randomblob(4)))||'-'||lower(hex(randomblob(2)))||'-4'||substr(lower(hex(randomblob(2))),2)||'-'||substr('89ab',1+(abs(random())%4),1)||substr(lower(hex(randomblob(2))),2)||'-'||lower(hex(randomblob(6)))),
  agent_id uuid NOT NULL REFERENCES agents(id),
  tool_id text NOT NULL,
  tool_version text NOT NULL,
  tool_hash text NOT NULL,
  resource_id uuid NOT NULL REFERENCES host_resources(id),
  resource_revision bigint NOT NULL,
  allowed_actions text[] NOT NULL,
  scope jsonb NOT NULL,
  revision bigint NOT NULL DEFAULT 1,
  approved_by text NOT NULL REFERENCES auth_user(id),
  created_at timestamptz NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  expires_at timestamptz,
  revoked_at timestamptz,
  FOREIGN KEY(tool_id,tool_version) REFERENCES host_tools(id,version),
  CHECK(revision > 0 AND resource_revision > 0),
  CHECK((length(tool_hash)=64 AND tool_hash NOT GLOB '*[^a-f0-9]*'))
);

CREATE TABLE approvals (
  id uuid NOT NULL PRIMARY KEY DEFAULT (lower(hex(randomblob(4)))||'-'||lower(hex(randomblob(2)))||'-4'||substr(lower(hex(randomblob(2))),2)||'-'||substr('89ab',1+(abs(random())%4),1)||substr(lower(hex(randomblob(2))),2)||'-'||lower(hex(randomblob(6)))),
  agent_id uuid NOT NULL REFERENCES agents(id),
  run_id uuid NOT NULL REFERENCES runs(id),
  lease_epoch bigint NOT NULL,
  tool_call_id uuid REFERENCES tool_calls(id),
  tool_id text NOT NULL,
  tool_version text NOT NULL,
  tool_hash text NOT NULL,
  input jsonb NOT NULL,
  input_hash text NOT NULL,
  resource_id uuid NOT NULL REFERENCES host_resources(id),
  resource_revision bigint NOT NULL,
  policy_version bigint NOT NULL,
  state text NOT NULL DEFAULT 'pending',
  decision text,
  approved_by text REFERENCES auth_user(id),
  expires_at timestamptz NOT NULL,
  resolved_at timestamptz,
  consumed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  FOREIGN KEY(run_id,agent_id) REFERENCES runs(id,agent_id),
  FOREIGN KEY(tool_id,tool_version) REFERENCES host_tools(id,version),
  CHECK((length(input_hash)=64 AND input_hash NOT GLOB '*[^a-f0-9]*') AND (length(tool_hash)=64 AND tool_hash NOT GLOB '*[^a-f0-9]*')),
  CHECK(lease_epoch >= 0 AND policy_version > 0 AND resource_revision > 0),
  CHECK(state IN ('pending','approved','denied','expired','revoked','consumed')),
  CHECK(decision IS NULL OR decision IN ('once','scope','deny')),
  CHECK(state NOT IN ('approved','consumed') OR (approved_by IS NOT NULL AND decision IN ('once','scope') AND resolved_at IS NOT NULL)),
  CHECK(state <> 'consumed' OR consumed_at IS NOT NULL)
);

CREATE TABLE host_operations (
  id uuid NOT NULL PRIMARY KEY DEFAULT (lower(hex(randomblob(4)))||'-'||lower(hex(randomblob(2)))||'-4'||substr(lower(hex(randomblob(2))),2)||'-'||substr('89ab',1+(abs(random())%4),1)||substr(lower(hex(randomblob(2))),2)||'-'||lower(hex(randomblob(6)))),
  agent_id uuid NOT NULL REFERENCES agents(id),
  run_id uuid NOT NULL REFERENCES runs(id),
  lease_epoch bigint NOT NULL,
  principal_id text NOT NULL,
  idempotency_key text NOT NULL,
  tool_id text NOT NULL,
  tool_version text NOT NULL,
  input jsonb NOT NULL,
  input_hash text NOT NULL,
  resource_id uuid NOT NULL REFERENCES host_resources(id),
  approval_id uuid UNIQUE REFERENCES approvals(id),
  grant_id uuid REFERENCES host_grants(id),
  grant_revision bigint NOT NULL,
  state text NOT NULL DEFAULT 'pending',
  process_group_id integer,
  exit_code integer,
  result jsonb,
  error jsonb,
  uncertain_effects boolean NOT NULL DEFAULT false,
  started_at timestamptz,
  completed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at timestamptz NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  UNIQUE(principal_id,idempotency_key),
  FOREIGN KEY(run_id,agent_id) REFERENCES runs(id,agent_id),
  FOREIGN KEY(tool_id,tool_version) REFERENCES host_tools(id,version),
  CHECK((length(input_hash)=64 AND input_hash NOT GLOB '*[^a-f0-9]*')),
  CHECK(lease_epoch >= 0 AND grant_revision > 0),
  CHECK(approval_id IS NOT NULL OR grant_id IS NOT NULL),
  CHECK(state IN ('pending','running','cancelling','succeeded','failed','cancelled','interrupted','uncertain'))
);

CREATE TABLE client_grants (
  grant_id uuid NOT NULL PRIMARY KEY DEFAULT (lower(hex(randomblob(4)))||'-'||lower(hex(randomblob(2)))||'-4'||substr(lower(hex(randomblob(2))),2)||'-'||substr('89ab',1+(abs(random())%4),1)||substr(lower(hex(randomblob(2))),2)||'-'||lower(hex(randomblob(6)))),
  owner_sub text NOT NULL REFERENCES auth_user(id),
  oauth_client_id text NOT NULL,
  flow_hash text NOT NULL UNIQUE,
  auth_session_id text NOT NULL,
  prefixes text[] NOT NULL DEFAULT '[]',
  permissions text[] NOT NULL DEFAULT '[]',
  requested_scopes text[] NOT NULL DEFAULT '[]',
  state text NOT NULL DEFAULT 'pending',
  created_at timestamptz NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  expires_at timestamptz NOT NULL,
  approved_at timestamptz,
  revoked_at timestamptz,
  CHECK(state IN ('pending','active','revoked')),
  CHECK(expires_at > created_at),
  CHECK(state <> 'revoked' OR revoked_at IS NOT NULL)
);

CREATE TABLE knowledge_vaults (
  id uuid NOT NULL PRIMARY KEY DEFAULT (lower(hex(randomblob(4)))||'-'||lower(hex(randomblob(2)))||'-4'||substr(lower(hex(randomblob(2))),2)||'-'||substr('89ab',1+(abs(random())%4),1)||substr(lower(hex(randomblob(2))),2)||'-'||lower(hex(randomblob(6)))),
  root_path text NOT NULL UNIQUE,
  managed_marker_id uuid,
  managed_writes_enabled boolean NOT NULL DEFAULT false,
  state text NOT NULL DEFAULT 'unavailable',
  reconciliation_generation bigint NOT NULL DEFAULT 0,
  reconciliation_completed_at timestamptz,
  last_error jsonb,
  created_at timestamptz NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  CHECK(state IN ('ready','reconciling','unavailable','error')),
  CHECK(reconciliation_generation >= 0),
  CHECK(NOT managed_writes_enabled OR managed_marker_id IS NOT NULL)
);

CREATE TABLE knowledge_dictionary (
  kind text NOT NULL,
  name text NOT NULL,
  version integer NOT NULL,
  label text NOT NULL,
  description text NOT NULL,
  created_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  PRIMARY KEY(kind,name,version),
  CHECK(kind IN ('type','relation')),
  CHECK(length(name) BETWEEN 1 AND 64 AND name GLOB '[a-z]*' AND name NOT GLOB '*[^a-z0-9_]*'),
  CHECK(version > 0)
);

CREATE TABLE knowledge_operations (
  id uuid NOT NULL PRIMARY KEY DEFAULT (lower(hex(randomblob(4)))||'-'||lower(hex(randomblob(2)))||'-4'||substr(lower(hex(randomblob(2))),2)||'-'||substr('89ab',1+(abs(random())%4),1)||substr(lower(hex(randomblob(2))),2)||'-'||lower(hex(randomblob(6)))),
  vault_id uuid NOT NULL REFERENCES knowledge_vaults(id),
  principal_id text NOT NULL,
  idempotency_key text NOT NULL,
  payload_hash text NOT NULL,
  kind text NOT NULL,
  record_id uuid NOT NULL UNIQUE,
  chain_root_id text NOT NULL,
  predecessor_id text,
  expected_revision text,
  payload jsonb NOT NULL,
  publish_state text NOT NULL DEFAULT 'reserved',
  path text NOT NULL,
  temporary_path text,
  source_revision text,
  source_session_id uuid REFERENCES sessions(id),
  source_run_id uuid REFERENCES runs(id),
  created_by text NOT NULL,
  error jsonb,
  recorded_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at timestamptz NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  UNIQUE(principal_id,idempotency_key),
  CHECK(kind IN ('knowledge','relation')),
  CHECK(publish_state IN ('reserved','publishing','recorded','failed','uncertain')),
  CHECK((length(payload_hash)=64 AND payload_hash NOT GLOB '*[^a-f0-9]*')),
  CHECK(source_revision IS NULL OR (length(source_revision)=64 AND source_revision NOT GLOB '*[^a-f0-9]*')),
  CHECK(expected_revision IS NULL OR (length(expected_revision)=64 AND expected_revision NOT GLOB '*[^a-f0-9]*')),
  CHECK((predecessor_id IS NULL) = (expected_revision IS NULL)),
  CHECK((path GLOB 'AgentOS/records/?*.md' AND substr(path,17,length(path)-19) NOT GLOB '*[^a-f0-9-]*') OR (path GLOB 'AgentOS/relations/?*.md' AND substr(path,19,length(path)-21) NOT GLOB '*[^a-f0-9-]*'))
);

CREATE TABLE knowledge_heads (
  vault_id uuid NOT NULL REFERENCES knowledge_vaults(id),
  root_id text NOT NULL,
  current_record_id text NOT NULL,
  pending_operation_id uuid UNIQUE REFERENCES knowledge_operations(id),
  generation bigint NOT NULL DEFAULT 1,
  state text NOT NULL DEFAULT 'ready',
  candidates jsonb NOT NULL DEFAULT '[]',
  updated_at timestamptz NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  PRIMARY KEY(vault_id,root_id),
  CHECK(generation > 0),
  CHECK(state IN ('ready','pending','conflicted','unresolved','source_changed'))
);

CREATE TABLE knowledge_nodes (
  id uuid NOT NULL PRIMARY KEY DEFAULT (lower(hex(randomblob(4)))||'-'||lower(hex(randomblob(2)))||'-4'||substr(lower(hex(randomblob(2))),2)||'-'||substr('89ab',1+(abs(random())%4),1)||substr(lower(hex(randomblob(2))),2)||'-'||lower(hex(randomblob(6)))),
  vault_id uuid NOT NULL REFERENCES knowledge_vaults(id),
  record_id text NOT NULL,
  path text NOT NULL,
  source_revision text NOT NULL,
  generation bigint NOT NULL DEFAULT 1,
  kind text NOT NULL,
  type text NOT NULL DEFAULT 'note',
  title text NOT NULL,
  body text NOT NULL,
  properties jsonb NOT NULL DEFAULT '{}',
  source_refs jsonb NOT NULL DEFAULT '[]',
  created_by text,
  operation_id uuid,
  source_session_id uuid REFERENCES sessions(id),
  source_run_id uuid REFERENCES runs(id),
  chain_root_id text NOT NULL,
  predecessor_id text,
  base_revision text,
  lineage_state text NOT NULL DEFAULT 'unresolved',
  lineage_candidates jsonb NOT NULL DEFAULT '[]',
  is_current_head boolean NOT NULL DEFAULT false,
  present boolean NOT NULL DEFAULT true,
  active boolean NOT NULL DEFAULT false,
  parsed_revision text,
  embedded_revision text,
  index_state text NOT NULL DEFAULT 'pending',
  indexed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at timestamptz NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  UNIQUE(vault_id,path),
  UNIQUE(id,vault_id),
  CHECK(generation > 0),
  CHECK((length(source_revision)=64 AND source_revision NOT GLOB '*[^a-f0-9]*')),
  CHECK(kind IN ('knowledge','relation','external')),
  CHECK(length(type) BETWEEN 1 AND 64 AND type GLOB '[a-z]*' AND type NOT GLOB '*[^a-z0-9_]*'),
  CHECK(lineage_state IN ('ready','conflicted','unresolved','source_changed','superseded')),
  CHECK(index_state IN ('pending','ready','degraded','conflicted'))
  -- CHECK(NOT active OR (present AND is_current_head AND lineage_state = 'ready')) is enforced by knowledge_nodes_active_insert
  -- and knowledge_nodes_invalidate: PostgreSQL cleared active in a BEFORE trigger before checking, SQLite cannot modify NEW.
);

CREATE TABLE knowledge_edges (
  id uuid NOT NULL PRIMARY KEY DEFAULT (lower(hex(randomblob(4)))||'-'||lower(hex(randomblob(2)))||'-4'||substr(lower(hex(randomblob(2))),2)||'-'||substr('89ab',1+(abs(random())%4),1)||substr(lower(hex(randomblob(2))),2)||'-'||lower(hex(randomblob(6)))),
  vault_id uuid NOT NULL REFERENCES knowledge_vaults(id),
  assertion_node_id uuid NOT NULL REFERENCES knowledge_nodes(id),
  assertion_record_id text NOT NULL,
  ordinal integer NOT NULL,
  assertion_path text NOT NULL,
  assertion_revision text NOT NULL,
  assertion_generation bigint NOT NULL,
  source_node_id uuid NOT NULL REFERENCES knowledge_nodes(id),
  target_node_id uuid NOT NULL REFERENCES knowledge_nodes(id),
  relation text NOT NULL,
  relation_kind text NOT NULL,
  claimed_source_id text NOT NULL,
  claimed_target_id text NOT NULL,
  claimed_source_revision text,
  claimed_target_revision text,
  evidence text,
  active boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  UNIQUE(vault_id,assertion_record_id,ordinal),
  FOREIGN KEY(assertion_node_id,vault_id) REFERENCES knowledge_nodes(id,vault_id),
  FOREIGN KEY(source_node_id,vault_id) REFERENCES knowledge_nodes(id,vault_id),
  FOREIGN KEY(target_node_id,vault_id) REFERENCES knowledge_nodes(id,vault_id),
  CHECK(ordinal >= 0 AND assertion_generation > 0),
  CHECK(length(relation) BETWEEN 1 AND 64 AND relation GLOB '[a-z]*' AND relation NOT GLOB '*[^a-z0-9_]*'),
  CHECK(relation_kind IN ('typed','reference')),
  CHECK((length(assertion_revision)=64 AND assertion_revision NOT GLOB '*[^a-f0-9]*'))
);

CREATE TABLE knowledge_chunks (
  id uuid NOT NULL PRIMARY KEY DEFAULT (lower(hex(randomblob(4)))||'-'||lower(hex(randomblob(2)))||'-4'||substr(lower(hex(randomblob(2))),2)||'-'||substr('89ab',1+(abs(random())%4),1)||substr(lower(hex(randomblob(2))),2)||'-'||lower(hex(randomblob(6)))),
  node_id uuid NOT NULL REFERENCES knowledge_nodes(id),
  ordinal integer NOT NULL,
  source_generation bigint NOT NULL,
  source_revision text NOT NULL,
  content_hash text NOT NULL,
  heading text,
  content text NOT NULL,
  embedding_model text,
  embedding_dimension integer,
  embedding vector,
  embedded_revision text,
  active boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  UNIQUE(node_id,source_generation,ordinal),
  CHECK(ordinal >= 0 AND source_generation > 0),
  CHECK((length(source_revision)=64 AND source_revision NOT GLOB '*[^a-f0-9]*') AND (length(content_hash)=64 AND content_hash NOT GLOB '*[^a-f0-9]*')),
  CHECK(embedding IS NULL OR (embedding_dimension = 1536 AND embedding_model IS NOT NULL AND embedded_revision = source_revision)),
  -- vector(1536): little-endian float32 BLOB of exactly 1536 dimensions.
  CONSTRAINT knowledge_chunks_embedding_dimension CHECK(embedding IS NULL OR (typeof(embedding) = 'blob' AND length(embedding) = 6144))
);

CREATE TABLE knowledge_diagnostics (
  -- GENERATED ALWAYS AS IDENTITY: assigned max+1 by knowledge_diagnostics_identity (rows are never deleted).
  id bigint PRIMARY KEY,
  vault_id uuid NOT NULL REFERENCES knowledge_vaults(id),
  node_id uuid REFERENCES knowledge_nodes(id),
  path text,
  record_id text,
  code text NOT NULL,
  details jsonb NOT NULL,
  source_generation bigint,
  resolved_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

CREATE TABLE knowledge_jobs (
  id uuid NOT NULL PRIMARY KEY DEFAULT (lower(hex(randomblob(4)))||'-'||lower(hex(randomblob(2)))||'-4'||substr(lower(hex(randomblob(2))),2)||'-'||substr('89ab',1+(abs(random())%4),1)||substr(lower(hex(randomblob(2))),2)||'-'||lower(hex(randomblob(6)))),
  vault_id uuid NOT NULL REFERENCES knowledge_vaults(id),
  node_id uuid REFERENCES knowledge_nodes(id),
  kind text NOT NULL,
  source_generation bigint,
  source_revision text,
  state text NOT NULL DEFAULT 'pending',
  error jsonb,
  created_at timestamptz NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  completed_at timestamptz,
  CHECK(kind IN ('reconcile','parse','embed')),
  CHECK(state IN ('pending','running','succeeded','failed','discarded'))
);

CREATE TABLE memory_operations (
  id uuid NOT NULL PRIMARY KEY DEFAULT (lower(hex(randomblob(4)))||'-'||lower(hex(randomblob(2)))||'-4'||substr(lower(hex(randomblob(2))),2)||'-'||substr('89ab',1+(abs(random())%4),1)||substr(lower(hex(randomblob(2))),2)||'-'||lower(hex(randomblob(6)))),
  principal_id text NOT NULL,
  idempotency_key text NOT NULL,
  payload_hash text NOT NULL,
  kind text NOT NULL,
  memory_id text,
  expected_revision text,
  text text,
  namespace text NOT NULL DEFAULT 'agent-os:shared',
  created_by text NOT NULL,
  source_session_id uuid REFERENCES sessions(id),
  source_run_id uuid REFERENCES runs(id),
  state text NOT NULL DEFAULT 'reserved',
  result jsonb,
  error jsonb,
  created_at timestamptz NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at timestamptz NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  completed_at timestamptz,
  UNIQUE(principal_id,idempotency_key),
  CHECK(kind IN ('add','update','delete')),
  CHECK(state IN ('reserved','publishing','recorded','failed','uncertain')),
  CHECK(namespace = 'agent-os:shared'),
  CHECK((length(payload_hash)=64 AND payload_hash NOT GLOB '*[^a-f0-9]*')),
  CHECK(expected_revision IS NULL OR (length(expected_revision)=64 AND expected_revision NOT GLOB '*[^a-f0-9]*')),
  CHECK(kind = 'add' OR (memory_id IS NOT NULL AND expected_revision IS NOT NULL)),
  CHECK(kind = 'delete' OR text IS NOT NULL)
);

CREATE TABLE memory_refs (
  memory_id text NOT NULL PRIMARY KEY,
  operation_id uuid NOT NULL REFERENCES memory_operations(id),
  namespace text NOT NULL DEFAULT 'agent-os:shared',
  created_by text NOT NULL,
  source_session_id uuid REFERENCES sessions(id),
  source_run_id uuid REFERENCES runs(id),
  revision text NOT NULL,
  text text NOT NULL,
  source_refs jsonb NOT NULL DEFAULT '[]',
  upstream_metadata jsonb NOT NULL,
  state text NOT NULL DEFAULT 'active',
  deleted_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at timestamptz NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  CHECK(namespace = 'agent-os:shared'),
  CHECK((length(revision)=64 AND revision NOT GLOB '*[^a-f0-9]*')),
  CHECK(state IN ('active','deleted','conflicted','uncertain')),
  CHECK(state <> 'deleted' OR deleted_at IS NOT NULL)
);

CREATE TABLE memory_events (
  id uuid NOT NULL PRIMARY KEY DEFAULT (lower(hex(randomblob(4)))||'-'||lower(hex(randomblob(2)))||'-4'||substr(lower(hex(randomblob(2))),2)||'-'||substr('89ab',1+(abs(random())%4),1)||substr(lower(hex(randomblob(2))),2)||'-'||lower(hex(randomblob(6)))),
  operation_id uuid NOT NULL REFERENCES memory_operations(id),
  memory_id text,
  upstream_event text NOT NULL,
  payload jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

CREATE TABLE memory_local_revisions (
  agent_id uuid NOT NULL REFERENCES agents(id),
  path text NOT NULL,
  revision text NOT NULL,
  source_run_id uuid REFERENCES runs(id),
  updated_at timestamptz NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  PRIMARY KEY(agent_id,path),
  CHECK(path = 'MEMORY.md' OR (length(path) = 13 AND path GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9].md')),
  CHECK((length(revision)=64 AND revision NOT GLOB '*[^a-f0-9]*'))
);

CREATE TABLE channel_settings (
  provider text NOT NULL PRIMARY KEY,
  configuration jsonb NOT NULL,
  credential_ref text NOT NULL,
  app_credential_ref text,
  revision bigint NOT NULL DEFAULT 1,
  enabled boolean NOT NULL DEFAULT false,
  state text NOT NULL DEFAULT 'unconfigured',
  last_error jsonb,
  updated_at timestamptz NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  CHECK(provider IN ('discord','slack','telegram')),
  CHECK(revision > 0),
  CHECK(state IN ('unconfigured','connecting','ready','error','disabled'))
);

CREATE TABLE channel_inbox (
  id uuid NOT NULL PRIMARY KEY DEFAULT (lower(hex(randomblob(4)))||'-'||lower(hex(randomblob(2)))||'-4'||substr(lower(hex(randomblob(2))),2)||'-'||substr('89ab',1+(abs(random())%4),1)||substr(lower(hex(randomblob(2))),2)||'-'||lower(hex(randomblob(6)))),
  provider text NOT NULL,
  external_event_id text NOT NULL,
  external_event_kind text NOT NULL,
  conversation_key text NOT NULL,
  sender_id text NOT NULL,
  command jsonb,
  raw_payload jsonb NOT NULL,
  reply_target jsonb NOT NULL,
  state text NOT NULL DEFAULT 'pending',
  ignore_reason text,
  run_id uuid REFERENCES runs(id),
  received_at timestamptz NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  processed_at timestamptz,
  UNIQUE(provider,external_event_id),
  CHECK(provider IN ('discord','slack','telegram')),
  CHECK(state IN ('pending','processed','ignored')),
  CHECK((state = 'pending') = (processed_at IS NULL))
);

CREATE TABLE channel_bindings (
  provider text NOT NULL,
  conversation_key text NOT NULL,
  principal_id text NOT NULL,
  session_id uuid NOT NULL REFERENCES sessions(id),
  last_submitted_run_id uuid REFERENCES runs(id),
  reply_target jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at timestamptz NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  PRIMARY KEY(provider,conversation_key),
  CHECK(provider IN ('discord','slack','telegram'))
);

CREATE TABLE channel_access (
  id uuid NOT NULL PRIMARY KEY DEFAULT (lower(hex(randomblob(4)))||'-'||lower(hex(randomblob(2)))||'-4'||substr(lower(hex(randomblob(2))),2)||'-'||substr('89ab',1+(abs(random())%4),1)||substr(lower(hex(randomblob(2))),2)||'-'||lower(hex(randomblob(6)))),
  provider text NOT NULL,
  principal_id text NOT NULL,
  sender_id text NOT NULL,
  scope jsonb NOT NULL,
  permissions text[] NOT NULL,
  created_at timestamptz NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  revoked_at timestamptz,
  CHECK(provider IN ('discord','slack','telegram'))
);

CREATE TABLE channel_outbox (
  id uuid NOT NULL PRIMARY KEY DEFAULT (lower(hex(randomblob(4)))||'-'||lower(hex(randomblob(2)))||'-4'||substr(lower(hex(randomblob(2))),2)||'-'||substr('89ab',1+(abs(random())%4),1)||substr(lower(hex(randomblob(2))),2)||'-'||lower(hex(randomblob(6)))),
  provider text NOT NULL,
  conversation_key text NOT NULL,
  run_id uuid NOT NULL REFERENCES runs(id),
  event_seq bigint NOT NULL REFERENCES events(seq),
  part integer NOT NULL,
  reply_target jsonb NOT NULL,
  payload jsonb NOT NULL,
  state text NOT NULL DEFAULT 'pending',
  external_channel_id text,
  external_thread_id text,
  external_message_id text,
  retry_at timestamptz,
  attempts integer NOT NULL DEFAULT 0,
  last_error jsonb,
  created_at timestamptz NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  sent_at timestamptz,
  UNIQUE(run_id,event_seq,part),
  FOREIGN KEY(provider,conversation_key) REFERENCES channel_bindings(provider,conversation_key),
  CHECK(state IN ('pending','sending','sent','retry','unknown','failed')),
  CHECK(part >= 0 AND attempts >= 0)
);

CREATE TABLE channel_cursors (
  provider text NOT NULL,
  consumer text NOT NULL,
  event_seq bigint NOT NULL DEFAULT 0,
  external_offset bigint,
  cursor jsonb,
  lease_owner uuid,
  lease_expires_at timestamptz,
  updated_at timestamptz NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  PRIMARY KEY(provider,consumer),
  CHECK(provider IN ('discord','slack','telegram')),
  CHECK(event_seq >= 0)
);

CREATE TABLE audit_log (
  -- GENERATED ALWAYS AS IDENTITY: assigned max+1 by audit_log_identity (append-only).
  seq bigint PRIMARY KEY,
  principal_id text NOT NULL,
  action text NOT NULL,
  resource_type text NOT NULL,
  resource_id text NOT NULL,
  run_id uuid REFERENCES runs(id),
  event_seq bigint REFERENCES events(seq),
  payload jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);


CREATE UNIQUE INDEX agents_one_active_orchestrator ON agents ((true)) WHERE is_orchestrator AND lifecycle = 'active';
CREATE UNIQUE INDEX runs_one_executing_per_agent ON runs(agent_id) WHERE state IN ('provisioning','running','waiting_child','waiting_approval','cancelling');
CREATE INDEX runs_fifo ON runs(agent_id,accepted_seq) WHERE state = 'queued';
CREATE INDEX runs_parent ON runs(parent_run_id);
CREATE INDEX runs_root ON runs(root_run_id);
CREATE INDEX sandboxes_agent_generation ON sandboxes(agent_id,generation);
CREATE UNIQUE INDEX sandboxes_one_live_agent ON sandboxes(agent_id) WHERE observed_state <> 'deleted';
CREATE UNIQUE INDEX agent_access_live ON agent_access(agent_id,principal_id) WHERE revoked_at IS NULL;
CREATE UNIQUE INDEX session_grants_live ON session_grants(session_id,principal_id) WHERE revoked_at IS NULL;
CREATE UNIQUE INDEX queue_reservations_held ON queue_reservations(run_id,kind) WHERE state = 'held';
CREATE INDEX queue_reservations_capacity ON queue_reservations(kind,agent_id) WHERE state = 'held';
CREATE INDEX wait_edges_target ON wait_edges(target_run_id);
CREATE INDEX events_run_cursor ON events(run_id,seq);
CREATE INDEX events_agent_cursor ON events(agent_id,seq);
CREATE INDEX events_session_cursor ON events(session_id,seq);
CREATE INDEX messages_session_cursor ON messages(session_id,event_seq);
CREATE INDEX tool_calls_run ON tool_calls(run_id,started_at);
CREATE INDEX artifacts_agent ON artifacts(agent_id,created_at);
CREATE INDEX terminals_agent ON terminals(agent_id,state);
CREATE INDEX host_grants_lookup ON host_grants(agent_id,tool_id,tool_version,resource_id) WHERE revoked_at IS NULL;
CREATE INDEX approvals_pending ON approvals(state,expires_at);
CREATE INDEX host_operations_run ON host_operations(run_id,state);
CREATE INDEX client_grants_owner ON client_grants(owner_sub,oauth_client_id,state);
CREATE UNIQUE INDEX knowledge_successor_reservation ON knowledge_operations(vault_id,predecessor_id) WHERE predecessor_id IS NOT NULL AND publish_state IN ('reserved','publishing','recorded','uncertain');
CREATE INDEX knowledge_operations_pending ON knowledge_operations(publish_state,created_at);
CREATE INDEX knowledge_nodes_identity ON knowledge_nodes(vault_id,record_id);
CREATE INDEX knowledge_nodes_lineage ON knowledge_nodes(vault_id,chain_root_id,lineage_state);
CREATE INDEX knowledge_nodes_current ON knowledge_nodes(vault_id,type) WHERE active;
-- knowledge_nodes_body_trgm / knowledge_nodes_title_trgm (pg_trgm GIN) are not recreated: keyword search scans the active set.
CREATE INDEX knowledge_edges_out ON knowledge_edges(vault_id,source_node_id,relation,target_node_id) WHERE active;
CREATE INDEX knowledge_edges_in ON knowledge_edges(vault_id,target_node_id,relation,source_node_id) WHERE active;
CREATE INDEX knowledge_chunks_current ON knowledge_chunks(node_id,source_generation) WHERE active;
-- knowledge_chunks_content_trgm (pg_trgm GIN) is not recreated.
-- Deliberately no ANN index: vectors use exact cosine similarity over the candidate set.
CREATE INDEX knowledge_jobs_pending ON knowledge_jobs(state,created_at);
CREATE INDEX knowledge_diagnostics_cursor ON knowledge_diagnostics(vault_id,id) WHERE resolved_at IS NULL;
CREATE INDEX memory_operations_uncertain ON memory_operations(state,created_at);
CREATE INDEX memory_refs_author ON memory_refs(created_by,state);
CREATE INDEX channel_inbox_pending ON channel_inbox(provider,received_at) WHERE state = 'pending';
CREATE INDEX channel_outbox_pending ON channel_outbox(provider,retry_at,created_at) WHERE state IN ('pending','retry');
CREATE INDEX auth_session_user ON auth_session(user_id);
CREATE INDEX auth_account_user ON auth_account(user_id);
CREATE INDEX auth_verification_identifier ON auth_verification(identifier);
CREATE INDEX auth_oauth_client_user ON auth_oauth_client(user_id);
CREATE INDEX auth_oauth_client_resource_resource ON auth_oauth_client_resource(resource_id);
CREATE INDEX auth_oauth_refresh_token_client ON auth_oauth_refresh_token(client_id);
CREATE INDEX auth_oauth_refresh_token_user ON auth_oauth_refresh_token(user_id);
CREATE INDEX auth_oauth_refresh_token_session ON auth_oauth_refresh_token(session_id);
CREATE INDEX auth_oauth_refresh_token_code ON auth_oauth_refresh_token(authorization_code_id);
CREATE INDEX auth_oauth_access_token_client ON auth_oauth_access_token(client_id);
CREATE INDEX auth_oauth_access_token_user ON auth_oauth_access_token(user_id);
CREATE INDEX auth_oauth_access_token_session ON auth_oauth_access_token(session_id);
CREATE INDEX auth_oauth_access_token_refresh ON auth_oauth_access_token(refresh_id);
CREATE INDEX auth_oauth_access_token_code ON auth_oauth_access_token(authorization_code_id);
CREATE INDEX auth_oauth_consent_client ON auth_oauth_consent(client_id);
CREATE INDEX auth_oauth_consent_user ON auth_oauth_consent(user_id);
CREATE INDEX auth_oauth_client_assertion_expiry ON auth_oauth_client_assertion(expires_at);

INSERT INTO owner_settings(singleton) VALUES(true);
INSERT INTO event_counter(singleton,value) VALUES(true,0);
INSERT INTO scheduler_limits(singleton) VALUES(true);

-- PostgreSQL aos_immutable(): one trigger per event (SQLite triggers have a single event).
CREATE TRIGGER agent_versions_immutable_update BEFORE UPDATE ON agent_versions BEGIN SELECT RAISE(ABORT,'23514: agent_versions is append-only'); END;
CREATE TRIGGER agent_versions_immutable_delete BEFORE DELETE ON agent_versions BEGIN SELECT RAISE(ABORT,'23514: agent_versions is append-only'); END;
CREATE TRIGGER resource_versions_immutable_update BEFORE UPDATE ON resource_versions BEGIN SELECT RAISE(ABORT,'23514: resource_versions is append-only'); END;
CREATE TRIGGER resource_versions_immutable_delete BEFORE DELETE ON resource_versions BEGIN SELECT RAISE(ABORT,'23514: resource_versions is append-only'); END;
CREATE TRIGGER agent_bindings_immutable_update BEFORE UPDATE ON agent_bindings BEGIN SELECT RAISE(ABORT,'23514: agent_bindings is append-only'); END;
CREATE TRIGGER agent_bindings_immutable_delete BEFORE DELETE ON agent_bindings BEGIN SELECT RAISE(ABORT,'23514: agent_bindings is append-only'); END;
CREATE TRIGGER knowledge_dictionary_immutable_update BEFORE UPDATE ON knowledge_dictionary BEGIN SELECT RAISE(ABORT,'23514: knowledge_dictionary is append-only'); END;
CREATE TRIGGER knowledge_dictionary_immutable_delete BEFORE DELETE ON knowledge_dictionary BEGIN SELECT RAISE(ABORT,'23514: knowledge_dictionary is append-only'); END;
CREATE TRIGGER events_immutable_update BEFORE UPDATE ON events BEGIN SELECT RAISE(ABORT,'23514: events is append-only'); END;
CREATE TRIGGER events_immutable_delete BEFORE DELETE ON events BEGIN SELECT RAISE(ABORT,'23514: events is append-only'); END;
-- A NULL seq exists only inside the INSERT that audit_log_identity completes.
CREATE TRIGGER audit_log_immutable_update BEFORE UPDATE ON audit_log WHEN OLD.seq IS NOT NULL BEGIN SELECT RAISE(ABORT,'23514: audit_log is append-only'); END;
CREATE TRIGGER audit_log_immutable_delete BEFORE DELETE ON audit_log BEGIN SELECT RAISE(ABORT,'23514: audit_log is append-only'); END;
CREATE TRIGGER host_tools_immutable_update BEFORE UPDATE ON host_tools BEGIN SELECT RAISE(ABORT,'23514: host_tools is append-only'); END;
CREATE TRIGGER host_tools_immutable_delete BEFORE DELETE ON host_tools BEGIN SELECT RAISE(ABORT,'23514: host_tools is append-only'); END;
CREATE TRIGGER owner_settings_no_delete BEFORE DELETE ON owner_settings BEGIN SELECT RAISE(ABORT,'23514: owner_settings is append-only'); END;
CREATE TRIGGER scheduler_limits_no_delete BEFORE DELETE ON scheduler_limits BEGIN SELECT RAISE(ABORT,'23514: scheduler_limits is append-only'); END;
CREATE TRIGGER event_counter_no_delete BEFORE DELETE ON event_counter BEGIN SELECT RAISE(ABORT,'23514: event_counter is append-only'); END;
CREATE TRIGGER client_grants_no_delete BEFORE DELETE ON client_grants BEGIN SELECT RAISE(ABORT,'23514: client_grants is append-only'); END;

-- GENERATED ALWAYS AS IDENTITY replacements. The tables are never deleted from, so max+1 never reuses a value;
-- explicit values remain possible for the PostgreSQL -> SQLite data copy.
CREATE TRIGGER runs_accepted_seq AFTER INSERT ON runs WHEN NEW.accepted_seq IS NULL BEGIN
  UPDATE runs SET accepted_seq = (SELECT coalesce(max(accepted_seq),0) + 1 FROM runs) WHERE rowid = NEW.rowid;
END;
CREATE TRIGGER audit_log_identity AFTER INSERT ON audit_log WHEN NEW.seq IS NULL BEGIN
  UPDATE audit_log SET seq = (SELECT coalesce(max(seq),0) + 1 FROM audit_log) WHERE rowid = NEW.rowid;
END;
CREATE TRIGGER knowledge_diagnostics_identity AFTER INSERT ON knowledge_diagnostics WHEN NEW.id IS NULL BEGIN
  UPDATE knowledge_diagnostics SET id = (SELECT coalesce(max(id),0) + 1 FROM knowledge_diagnostics) WHERE rowid = NEW.rowid;
END;

-- PostgreSQL deferred constraint trigger aos_setup_invariant(): SQLite has no deferred triggers, so the invariant is checked
-- after every statement (stricter: a transaction cannot pass through a violating state; no code path does).
CREATE TRIGGER owner_installation_invariant_insert AFTER INSERT ON owner_settings BEGIN
  SELECT RAISE(ABORT,'23514: completed setup requires one owner and exactly one active orchestrator') WHERE EXISTS(SELECT 1 FROM owner_settings WHERE singleton AND setup_complete AND (user_id IS NULL OR (SELECT count(*) FROM agents WHERE is_orchestrator AND lifecycle = 'active') <> 1));
END;
CREATE TRIGGER owner_installation_invariant_update AFTER UPDATE ON owner_settings BEGIN
  SELECT RAISE(ABORT,'23514: completed setup requires one owner and exactly one active orchestrator') WHERE EXISTS(SELECT 1 FROM owner_settings WHERE singleton AND setup_complete AND (user_id IS NULL OR (SELECT count(*) FROM agents WHERE is_orchestrator AND lifecycle = 'active') <> 1));
END;
CREATE TRIGGER owner_installation_invariant_delete AFTER DELETE ON owner_settings BEGIN
  SELECT RAISE(ABORT,'23514: completed setup requires one owner and exactly one active orchestrator') WHERE EXISTS(SELECT 1 FROM owner_settings WHERE singleton AND setup_complete AND (user_id IS NULL OR (SELECT count(*) FROM agents WHERE is_orchestrator AND lifecycle = 'active') <> 1));
END;
CREATE TRIGGER orchestrator_installation_invariant_insert AFTER INSERT ON agents BEGIN
  SELECT RAISE(ABORT,'23514: completed setup requires one owner and exactly one active orchestrator') WHERE EXISTS(SELECT 1 FROM owner_settings WHERE singleton AND setup_complete AND (user_id IS NULL OR (SELECT count(*) FROM agents WHERE is_orchestrator AND lifecycle = 'active') <> 1));
END;
CREATE TRIGGER orchestrator_installation_invariant_update AFTER UPDATE ON agents BEGIN
  SELECT RAISE(ABORT,'23514: completed setup requires one owner and exactly one active orchestrator') WHERE EXISTS(SELECT 1 FROM owner_settings WHERE singleton AND setup_complete AND (user_id IS NULL OR (SELECT count(*) FROM agents WHERE is_orchestrator AND lifecycle = 'active') <> 1));
END;
CREATE TRIGGER orchestrator_installation_invariant_delete AFTER DELETE ON agents BEGIN
  SELECT RAISE(ABORT,'23514: completed setup requires one owner and exactly one active orchestrator') WHERE EXISTS(SELECT 1 FROM owner_settings WHERE singleton AND setup_complete AND (user_id IS NULL OR (SELECT count(*) FROM agents WHERE is_orchestrator AND lifecycle = 'active') <> 1));
END;

-- aos_session_guard()
CREATE TRIGGER sessions_guard_insert BEFORE INSERT ON sessions BEGIN
  SELECT RAISE(ABORT,'23514: session harness must match pinned profile') WHERE (SELECT profile->>'harness' FROM agent_versions WHERE agent_id = NEW.agent_id AND version = NEW.profile_version) IS NOT NEW.harness;
END;
CREATE TRIGGER sessions_guard_update BEFORE UPDATE ON sessions BEGIN
  SELECT RAISE(ABORT,'23514: session harness must match pinned profile') WHERE (SELECT profile->>'harness' FROM agent_versions WHERE agent_id = NEW.agent_id AND version = NEW.profile_version) IS NOT NEW.harness;
  SELECT RAISE(ABORT,'23514: session identity, pinned profile and closed state are immutable')
  WHERE (NEW.id,NEW.agent_id,NEW.profile_version,NEW.harness,NEW.created_by,NEW.created_at) IS NOT (OLD.id,OLD.agent_id,OLD.profile_version,OLD.harness,OLD.created_by,OLD.created_at)
    OR (OLD.native_session_id IS NOT NULL AND NEW.native_session_id IS NOT OLD.native_session_id)
    OR (OLD.native_state_path IS NOT NULL AND NEW.native_state_path IS NOT OLD.native_state_path)
    OR (OLD.state = 'closed' AND (NEW.id,NEW.agent_id,NEW.profile_version,NEW.harness,NEW.native_session_id,NEW.native_state_path,NEW.state,NEW.created_by,NEW.created_at,NEW.closed_at)
      IS NOT (OLD.id,OLD.agent_id,OLD.profile_version,OLD.harness,OLD.native_session_id,OLD.native_state_path,OLD.state,OLD.created_by,OLD.created_at,OLD.closed_at));
END;

-- PostgreSQL deferred constraint trigger aos_agent_profile_guard(): checked from both sides instead. agent_versions rows are
-- immutable and agents_profile_fk (deferred) guarantees the pinned version exists at commit, so every committed agent was
-- compared with its version when the later of the two rows was written.
CREATE TRIGGER agent_profile_matches_insert AFTER INSERT ON agents BEGIN
  SELECT RAISE(ABORT,'23514: agent harness must match selected profile') WHERE EXISTS(SELECT 1 FROM agent_versions WHERE agent_id = NEW.id AND version = NEW.profile_version AND profile->>'harness' IS NOT NEW.harness);
END;
CREATE TRIGGER agent_profile_matches_update AFTER UPDATE ON agents BEGIN
  SELECT RAISE(ABORT,'23514: agent harness must match selected profile') WHERE EXISTS(SELECT 1 FROM agent_versions WHERE agent_id = NEW.id AND version = NEW.profile_version AND profile->>'harness' IS NOT NEW.harness);
END;
CREATE TRIGGER agent_profile_matches_version AFTER INSERT ON agent_versions BEGIN
  SELECT RAISE(ABORT,'23514: agent harness must match selected profile') WHERE EXISTS(SELECT 1 FROM agents WHERE id = NEW.agent_id AND profile_version = NEW.version AND harness IS NOT (NEW.profile->>'harness'));
END;

-- aos_run_guard(). accepted_seq is NULL only while runs_accepted_seq completes the INSERT.
CREATE TRIGGER runs_guard BEFORE UPDATE ON runs WHEN OLD.accepted_seq IS NOT NULL BEGIN
  SELECT RAISE(ABORT,'23514: terminal run is immutable; resume creates a new run')
  WHERE OLD.state IN ('succeeded','failed','cancelled','interrupted')
    AND (NEW.id,NEW.session_id,NEW.agent_id,NEW.parent_run_id,NEW.root_run_id,NEW.retry_of,NEW.accepted_seq,NEW.principal_id,NEW.idempotency_key,NEW.payload_hash,NEW.input,NEW.state,NEW.lease_epoch,NEW.limits,NEW.result,NEW.error,NEW.cancellation_requested_at,NEW.started_at,NEW.completed_at,NEW.created_at)
      IS NOT (OLD.id,OLD.session_id,OLD.agent_id,OLD.parent_run_id,OLD.root_run_id,OLD.retry_of,OLD.accepted_seq,OLD.principal_id,OLD.idempotency_key,OLD.payload_hash,OLD.input,OLD.state,OLD.lease_epoch,OLD.limits,OLD.result,OLD.error,OLD.cancellation_requested_at,OLD.started_at,OLD.completed_at,OLD.created_at);
  SELECT RAISE(ABORT,'23514: run identity, input and acceptance order are immutable; epoch cannot decrease')
  WHERE (NEW.id,NEW.session_id,NEW.agent_id,NEW.parent_run_id,NEW.root_run_id,NEW.retry_of,NEW.accepted_seq,NEW.principal_id,NEW.idempotency_key,NEW.payload_hash,NEW.input,NEW.limits,NEW.created_at)
      IS NOT (OLD.id,OLD.session_id,OLD.agent_id,OLD.parent_run_id,OLD.root_run_id,OLD.retry_of,OLD.accepted_seq,OLD.principal_id,OLD.idempotency_key,OLD.payload_hash,OLD.input,OLD.limits,OLD.created_at)
    OR NEW.lease_epoch < OLD.lease_epoch;
END;
CREATE TRIGGER runs_no_delete BEFORE DELETE ON runs BEGIN SELECT RAISE(ABORT,'23514: runs is append-only'); END;

-- PostgreSQL deferred constraint trigger aos_run_tree_guard(). Tree columns are immutable (runs_guard) and runs are never
-- deleted, so checking each insert against existing rows in both directions (parent written first or child written first)
-- covers the same tree at commit; parent/root FKs stay deferred.
CREATE TRIGGER runs_tree_guard AFTER INSERT ON runs BEGIN
  SELECT RAISE(ABORT,'23514: root run must name itself') WHERE NEW.parent_run_id IS NULL AND NEW.root_run_id <> NEW.id;
  SELECT RAISE(ABORT,'23514: child must share parent root') WHERE NEW.parent_run_id IS NOT NULL AND EXISTS(SELECT 1 FROM runs WHERE id = NEW.parent_run_id AND root_run_id IS NOT NEW.root_run_id);
  SELECT RAISE(ABORT,'23514: child must share parent root') WHERE EXISTS(SELECT 1 FROM runs WHERE parent_run_id = NEW.id AND id <> NEW.id AND root_run_id IS NOT NEW.root_run_id);
  SELECT RAISE(ABORT,'23514: run ancestry cycle') WHERE NEW.parent_run_id IS NOT NULL AND EXISTS(WITH RECURSIVE ancestors(id,parent_run_id) AS (
      SELECT id,parent_run_id FROM runs WHERE id = NEW.parent_run_id
      UNION SELECT r.id,r.parent_run_id FROM runs r JOIN ancestors a ON r.id = a.parent_run_id
    ) SELECT 1 FROM ancestors WHERE id = NEW.id);
  SELECT RAISE(ABORT,'23514: retry must retain original session') WHERE NEW.retry_of IS NOT NULL AND (SELECT session_id FROM runs WHERE id = NEW.retry_of) IS NOT NEW.session_id;
END;

-- aos_event_counter_guard() / aos_event_cursor_guard()
CREATE TRIGGER event_counter_monotonic BEFORE UPDATE ON event_counter BEGIN
  SELECT RAISE(ABORT,'23514: event counter must advance exactly once under its row lock') WHERE NEW.singleton IS NOT OLD.singleton OR NEW.value <> OLD.value + 1;
END;
CREATE TRIGGER events_commit_cursor BEFORE INSERT ON events BEGIN
  SELECT RAISE(ABORT,'23514: event seq must use locked counter value') WHERE NEW.seq <> (SELECT value FROM event_counter WHERE singleton);
END;

-- aos_client_grant_guard()
CREATE TRIGGER client_grants_guard_insert BEFORE INSERT ON client_grants BEGIN
  SELECT RAISE(ABORT,'23514: grant reservation requires owner login session') WHERE NOT EXISTS(SELECT 1 FROM auth_session WHERE id = NEW.auth_session_id AND user_id = NEW.owner_sub);
  SELECT RAISE(ABORT,'23514: grant subject is not the singleton owner') WHERE NOT EXISTS(SELECT 1 FROM owner_settings WHERE singleton AND user_id = NEW.owner_sub);
END;
CREATE TRIGGER client_grants_guard_update BEFORE UPDATE ON client_grants BEGIN
  SELECT RAISE(ABORT,'23514: grant binding and active scope are immutable; revoked IDs cannot reactivate')
  WHERE (NEW.grant_id,NEW.owner_sub,NEW.oauth_client_id,NEW.flow_hash,NEW.auth_session_id,NEW.created_at) IS NOT (OLD.grant_id,OLD.owner_sub,OLD.oauth_client_id,OLD.flow_hash,OLD.auth_session_id,OLD.created_at)
    OR (OLD.state = 'revoked' AND (NEW.grant_id,NEW.owner_sub,NEW.oauth_client_id,NEW.flow_hash,NEW.auth_session_id,NEW.prefixes,NEW.permissions,NEW.requested_scopes,NEW.state,NEW.created_at,NEW.expires_at,NEW.approved_at,NEW.revoked_at)
      IS NOT (OLD.grant_id,OLD.owner_sub,OLD.oauth_client_id,OLD.flow_hash,OLD.auth_session_id,OLD.prefixes,OLD.permissions,OLD.requested_scopes,OLD.state,OLD.created_at,OLD.expires_at,OLD.approved_at,OLD.revoked_at))
    OR (OLD.state = 'active' AND NEW.state NOT IN ('active','revoked'))
    OR (OLD.state = 'active' AND (NEW.prefixes,NEW.permissions,NEW.requested_scopes,NEW.expires_at,NEW.approved_at) IS NOT (OLD.prefixes,OLD.permissions,OLD.requested_scopes,OLD.expires_at,OLD.approved_at));
END;

-- aos_approval_guard()
CREATE TRIGGER approvals_guard BEFORE UPDATE ON approvals BEGIN
  SELECT RAISE(ABORT,'23514: approval is input-bound and single use')
  WHERE (NEW.id,NEW.agent_id,NEW.run_id,NEW.lease_epoch,NEW.tool_id,NEW.tool_version,NEW.tool_hash,NEW.input,NEW.input_hash,NEW.resource_id,NEW.resource_revision,NEW.policy_version,NEW.expires_at)
      IS NOT (OLD.id,OLD.agent_id,OLD.run_id,OLD.lease_epoch,OLD.tool_id,OLD.tool_version,OLD.tool_hash,OLD.input,OLD.input_hash,OLD.resource_id,OLD.resource_revision,OLD.policy_version,OLD.expires_at)
    OR (OLD.state IN ('consumed','denied','expired','revoked') AND (NEW.id,NEW.agent_id,NEW.run_id,NEW.lease_epoch,NEW.tool_call_id,NEW.tool_id,NEW.tool_version,NEW.tool_hash,NEW.input,NEW.input_hash,NEW.resource_id,NEW.resource_revision,NEW.policy_version,NEW.state,NEW.decision,NEW.approved_by,NEW.expires_at,NEW.resolved_at,NEW.consumed_at,NEW.created_at)
      IS NOT (OLD.id,OLD.agent_id,OLD.run_id,OLD.lease_epoch,OLD.tool_call_id,OLD.tool_id,OLD.tool_version,OLD.tool_hash,OLD.input,OLD.input_hash,OLD.resource_id,OLD.resource_revision,OLD.policy_version,OLD.state,OLD.decision,OLD.approved_by,OLD.expires_at,OLD.resolved_at,OLD.consumed_at,OLD.created_at))
    OR (OLD.state = 'approved' AND NEW.state NOT IN ('approved','consumed','expired','revoked'));
END;

-- aos_knowledge_operation_guard()
CREATE TRIGGER knowledge_operations_guard BEFORE UPDATE ON knowledge_operations BEGIN
  SELECT RAISE(ABORT,'23514: publish journal identity and recorded operation are immutable')
  WHERE (NEW.id,NEW.vault_id,NEW.principal_id,NEW.idempotency_key,NEW.payload_hash,NEW.kind,NEW.record_id,NEW.chain_root_id,NEW.predecessor_id,NEW.expected_revision,NEW.payload,NEW.path,NEW.created_by)
      IS NOT (OLD.id,OLD.vault_id,OLD.principal_id,OLD.idempotency_key,OLD.payload_hash,OLD.kind,OLD.record_id,OLD.chain_root_id,OLD.predecessor_id,OLD.expected_revision,OLD.payload,OLD.path,OLD.created_by)
    OR (OLD.publish_state = 'recorded' AND (NEW.id,NEW.vault_id,NEW.principal_id,NEW.idempotency_key,NEW.payload_hash,NEW.kind,NEW.record_id,NEW.chain_root_id,NEW.predecessor_id,NEW.expected_revision,NEW.payload,NEW.publish_state,NEW.path,NEW.temporary_path,NEW.source_revision,NEW.source_session_id,NEW.source_run_id,NEW.created_by,NEW.error,NEW.recorded_at,NEW.created_at,NEW.updated_at)
      IS NOT (OLD.id,OLD.vault_id,OLD.principal_id,OLD.idempotency_key,OLD.payload_hash,OLD.kind,OLD.record_id,OLD.chain_root_id,OLD.predecessor_id,OLD.expected_revision,OLD.payload,OLD.publish_state,OLD.path,OLD.temporary_path,OLD.source_revision,OLD.source_session_id,OLD.source_run_id,OLD.created_by,OLD.error,OLD.recorded_at,OLD.created_at,OLD.updated_at));
END;

-- aos_knowledge_invalidate(): PostgreSQL rewrote NEW in a BEFORE trigger. SQLite cannot modify NEW, so the decrease check
-- stays BEFORE and the invalidation is applied to the written row AFTER UPDATE (UPDATE ... RETURNING therefore shows the
-- pre-invalidation values). The former table CHECK (an active node is a present, current, ready head) is evaluated after
-- the invalidation, as PostgreSQL evaluated it after its BEFORE trigger.
CREATE TRIGGER knowledge_nodes_invalidate_generation BEFORE UPDATE ON knowledge_nodes
WHEN (NEW.path,NEW.source_revision,NEW.present,NEW.is_current_head,NEW.lineage_state,NEW.chain_root_id,NEW.predecessor_id,NEW.base_revision)
  IS (OLD.path,OLD.source_revision,OLD.present,OLD.is_current_head,OLD.lineage_state,OLD.chain_root_id,OLD.predecessor_id,OLD.base_revision)
  AND NEW.generation < OLD.generation
BEGIN
  SELECT RAISE(ABORT,'23514: source generation cannot decrease');
END;
CREATE TRIGGER knowledge_nodes_invalidate AFTER UPDATE ON knowledge_nodes BEGIN
  UPDATE knowledge_nodes SET generation = max(OLD.generation + 1,NEW.generation),active = false,parsed_revision = NULL,embedded_revision = NULL,
    index_state = CASE WHEN NEW.lineage_state = 'conflicted' THEN 'conflicted' ELSE 'pending' END
  WHERE id = NEW.id AND (NEW.path,NEW.source_revision,NEW.present,NEW.is_current_head,NEW.lineage_state,NEW.chain_root_id,NEW.predecessor_id,NEW.base_revision)
    IS NOT (OLD.path,OLD.source_revision,OLD.present,OLD.is_current_head,OLD.lineage_state,OLD.chain_root_id,OLD.predecessor_id,OLD.base_revision);
  UPDATE knowledge_chunks SET active = false WHERE node_id = OLD.id
    AND (NEW.path,NEW.source_revision,NEW.present,NEW.is_current_head,NEW.lineage_state,NEW.chain_root_id,NEW.predecessor_id,NEW.base_revision)
    IS NOT (OLD.path,OLD.source_revision,OLD.present,OLD.is_current_head,OLD.lineage_state,OLD.chain_root_id,OLD.predecessor_id,OLD.base_revision);
  UPDATE knowledge_edges SET active = false WHERE (assertion_node_id = OLD.id OR source_node_id = OLD.id OR target_node_id = OLD.id)
    AND (NEW.path,NEW.source_revision,NEW.present,NEW.is_current_head,NEW.lineage_state,NEW.chain_root_id,NEW.predecessor_id,NEW.base_revision)
    IS NOT (OLD.path,OLD.source_revision,OLD.present,OLD.is_current_head,OLD.lineage_state,OLD.chain_root_id,OLD.predecessor_id,OLD.base_revision);
  SELECT RAISE(ABORT,'23514: knowledge_nodes_active_check: an active node must be a present, current, ready head')
  FROM knowledge_nodes WHERE id = NEW.id AND active AND NOT (present AND is_current_head AND lineage_state = 'ready');
END;
CREATE TRIGGER knowledge_nodes_active_insert BEFORE INSERT ON knowledge_nodes
WHEN NEW.active AND NOT (NEW.present AND NEW.is_current_head AND NEW.lineage_state = 'ready')
BEGIN
  SELECT RAISE(ABORT,'23514: knowledge_nodes_active_check: an active node must be a present, current, ready head');
END;

-- aos_knowledge_derived_guard()
CREATE TRIGGER knowledge_chunks_current_insert BEFORE INSERT ON knowledge_chunks BEGIN
  SELECT RAISE(ABORT,'23514: stale knowledge chunk generation') WHERE NEW.active AND EXISTS(SELECT 1 FROM knowledge_nodes s WHERE s.id = NEW.node_id
    AND (NOT s.present OR NOT s.is_current_head OR s.lineage_state <> 'ready' OR s.generation <> NEW.source_generation OR s.source_revision <> NEW.source_revision));
END;
CREATE TRIGGER knowledge_chunks_current_update BEFORE UPDATE ON knowledge_chunks BEGIN
  SELECT RAISE(ABORT,'23514: stale knowledge chunk generation') WHERE NEW.active AND EXISTS(SELECT 1 FROM knowledge_nodes s WHERE s.id = NEW.node_id
    AND (NOT s.present OR NOT s.is_current_head OR s.lineage_state <> 'ready' OR s.generation <> NEW.source_generation OR s.source_revision <> NEW.source_revision));
END;
CREATE TRIGGER knowledge_edges_current_insert BEFORE INSERT ON knowledge_edges BEGIN
  SELECT RAISE(ABORT,'23514: stale knowledge assertion generation') WHERE NEW.active AND EXISTS(SELECT 1 FROM knowledge_nodes s WHERE s.id = NEW.assertion_node_id
    AND (NOT s.present OR NOT s.is_current_head OR s.lineage_state <> 'ready' OR s.generation <> NEW.assertion_generation OR s.source_revision <> NEW.assertion_revision OR s.path <> NEW.assertion_path));
  SELECT RAISE(ABORT,'23514: knowledge edge endpoint is not current') WHERE NEW.active AND EXISTS(SELECT 1 FROM knowledge_nodes WHERE id IN (NEW.source_node_id,NEW.target_node_id) AND (NOT present OR NOT is_current_head OR lineage_state <> 'ready'));
END;
CREATE TRIGGER knowledge_edges_current_update BEFORE UPDATE ON knowledge_edges BEGIN
  SELECT RAISE(ABORT,'23514: stale knowledge assertion generation') WHERE NEW.active AND EXISTS(SELECT 1 FROM knowledge_nodes s WHERE s.id = NEW.assertion_node_id
    AND (NOT s.present OR NOT s.is_current_head OR s.lineage_state <> 'ready' OR s.generation <> NEW.assertion_generation OR s.source_revision <> NEW.assertion_revision OR s.path <> NEW.assertion_path));
  SELECT RAISE(ABORT,'23514: knowledge edge endpoint is not current') WHERE NEW.active AND EXISTS(SELECT 1 FROM knowledge_nodes WHERE id IN (NEW.source_node_id,NEW.target_node_id) AND (NOT present OR NOT is_current_head OR lineage_state <> 'ready'));
END;

-- aos_identity_guard(mutable columns...): PostgreSQL compared to_jsonb(row) minus the listed columns; SQLite compares every
-- other column explicitly. A migration that adds a column to one of these tables must recreate its trigger.
CREATE TRIGGER idempotency_identity BEFORE UPDATE ON idempotency BEGIN
  SELECT RAISE(ABORT,'23514: idempotency operation identity is immutable')
  WHERE (NEW.principal_id,NEW.key,NEW.payload_hash,NEW.resource_type,NEW.resource_id,NEW.created_at) IS NOT (OLD.principal_id,OLD.key,OLD.payload_hash,OLD.resource_type,OLD.resource_id,OLD.created_at);
END;
CREATE TRIGGER host_operation_identity BEFORE UPDATE ON host_operations BEGIN
  SELECT RAISE(ABORT,'23514: host_operations operation identity is immutable')
  WHERE (NEW.id,NEW.agent_id,NEW.run_id,NEW.principal_id,NEW.idempotency_key,NEW.tool_id,NEW.tool_version,NEW.input,NEW.input_hash,NEW.resource_id,NEW.approval_id,NEW.grant_id,NEW.grant_revision,NEW.created_at)
    IS NOT (OLD.id,OLD.agent_id,OLD.run_id,OLD.principal_id,OLD.idempotency_key,OLD.tool_id,OLD.tool_version,OLD.input,OLD.input_hash,OLD.resource_id,OLD.approval_id,OLD.grant_id,OLD.grant_revision,OLD.created_at);
END;
CREATE TRIGGER memory_operation_identity BEFORE UPDATE ON memory_operations BEGIN
  SELECT RAISE(ABORT,'23514: memory_operations operation identity is immutable')
  WHERE (NEW.id,NEW.principal_id,NEW.idempotency_key,NEW.payload_hash,NEW.kind,NEW.expected_revision,NEW.text,NEW.namespace,NEW.created_by,NEW.source_session_id,NEW.source_run_id,NEW.created_at)
    IS NOT (OLD.id,OLD.principal_id,OLD.idempotency_key,OLD.payload_hash,OLD.kind,OLD.expected_revision,OLD.text,OLD.namespace,OLD.created_by,OLD.source_session_id,OLD.source_run_id,OLD.created_at);
END;
CREATE TRIGGER terminal_identity BEFORE UPDATE ON terminals BEGIN
  SELECT RAISE(ABORT,'23514: terminals operation identity is immutable')
  WHERE (NEW.id,NEW.agent_id,NEW.sandbox_id,NEW.generation,NEW.owner_run_id,NEW.created_by,NEW.tmux_session,NEW.created_at) IS NOT (OLD.id,OLD.agent_id,OLD.sandbox_id,OLD.generation,OLD.owner_run_id,OLD.created_by,OLD.tmux_session,OLD.created_at);
END;
CREATE TRIGGER queue_reservation_identity BEFORE UPDATE ON queue_reservations BEGIN
  SELECT RAISE(ABORT,'23514: queue_reservations operation identity is immutable')
  WHERE (NEW.id,NEW.run_id,NEW.agent_id,NEW.kind,NEW.reserved_by_run_id,NEW.created_at) IS NOT (OLD.id,OLD.run_id,OLD.agent_id,OLD.kind,OLD.reserved_by_run_id,OLD.created_at);
END;
CREATE TRIGGER channel_inbox_identity BEFORE UPDATE ON channel_inbox BEGIN
  SELECT RAISE(ABORT,'23514: channel_inbox operation identity is immutable')
  WHERE (NEW.id,NEW.provider,NEW.external_event_id,NEW.external_event_kind,NEW.conversation_key,NEW.sender_id,NEW.command,NEW.raw_payload,NEW.reply_target,NEW.received_at)
    IS NOT (OLD.id,OLD.provider,OLD.external_event_id,OLD.external_event_kind,OLD.conversation_key,OLD.sender_id,OLD.command,OLD.raw_payload,OLD.reply_target,OLD.received_at);
END;

-- aos_memory_tombstone_guard()
CREATE TRIGGER memory_refs_tombstone BEFORE UPDATE ON memory_refs BEGIN
  SELECT RAISE(ABORT,'23514: deleted shared memory must not be resurrected')
  WHERE OLD.state = 'deleted' AND (NEW.memory_id,NEW.operation_id,NEW.namespace,NEW.created_by,NEW.source_session_id,NEW.source_run_id,NEW.revision,NEW.text,NEW.source_refs,NEW.upstream_metadata,NEW.state,NEW.deleted_at,NEW.created_at,NEW.updated_at)
    IS NOT (OLD.memory_id,OLD.operation_id,OLD.namespace,OLD.created_by,OLD.source_session_id,OLD.source_run_id,OLD.revision,OLD.text,OLD.source_refs,OLD.upstream_metadata,OLD.state,OLD.deleted_at,OLD.created_at,OLD.updated_at);
  SELECT RAISE(ABORT,'23514: shared memory authorship and scope are immutable')
  WHERE (NEW.memory_id,NEW.namespace,NEW.created_by,NEW.source_session_id,NEW.source_run_id,NEW.created_at) IS NOT (OLD.memory_id,OLD.namespace,OLD.created_by,OLD.source_session_id,OLD.source_run_id,OLD.created_at);
END;
CREATE TRIGGER memory_refs_no_delete BEFORE DELETE ON memory_refs BEGIN SELECT RAISE(ABORT,'23514: memory_refs is append-only'); END;
CREATE TRIGGER idempotency_no_delete BEFORE DELETE ON idempotency BEGIN SELECT RAISE(ABORT,'23514: idempotency is append-only'); END;
CREATE TRIGGER knowledge_operations_no_delete BEFORE DELETE ON knowledge_operations BEGIN SELECT RAISE(ABORT,'23514: knowledge_operations is append-only'); END;
CREATE TRIGGER memory_operations_no_delete BEFORE DELETE ON memory_operations BEGIN SELECT RAISE(ABORT,'23514: memory_operations is append-only'); END;

INSERT INTO knowledge_dictionary(kind,name,version,label,description,created_by) VALUES
  ('type','note',1,'노트','일반 Markdown 지식 문서','system:bootstrap'),
  ('type','concept',1,'개념','명시적으로 기록된 개념','system:bootstrap'),
  ('type','person',1,'사람','사람에 관한 지식','system:bootstrap'),
  ('type','project',1,'프로젝트','프로젝트에 관한 지식','system:bootstrap'),
  ('type','task',1,'태스크','작업에 관한 지식','system:bootstrap'),
  ('relation','references',1,'참조','원문에서 다른 문서를 참조함','system:bootstrap'),
  ('relation','relates_to',1,'관련','근거가 명시된 연관 관계','system:bootstrap'),
  ('relation','depends_on',1,'의존','대상에 대한 명시적 의존 관계','system:bootstrap'),
  ('relation','part_of',1,'부분','대상의 일부임을 명시한 관계','system:bootstrap');

