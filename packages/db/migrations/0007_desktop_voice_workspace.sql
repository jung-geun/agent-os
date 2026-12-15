-- SQLite cannot add table constraints, drop NOT NULL or add NOT NULL columns later. Migrations always run in order on a fresh
-- database, so main_desktops carries its final 0011/0015 shape and compute_reservations its final 0014 resource kinds here.
CREATE TABLE main_desktops (
  id uuid NOT NULL PRIMARY KEY DEFAULT (lower(hex(randomblob(4)))||'-'||lower(hex(randomblob(2)))||'-4'||substr(lower(hex(randomblob(2))),2)||'-'||substr('89ab',1+(abs(random())%4),1)||substr(lower(hex(randomblob(2))),2)||'-'||lower(hex(randomblob(6)))),
  -- 0015_host_desktop: historical Main link is optional.
  main_id uuid UNIQUE REFERENCES main_agents(id),
  desired text NOT NULL DEFAULT 'stopped' CHECK (desired IN ('running','stopped')),
  observed text NOT NULL DEFAULT 'unallocated' CHECK (observed IN ('unallocated','starting','ready','stopped','reconciling','error')),
  generation integer NOT NULL DEFAULT 0 CHECK (generation >= 0),
  spec jsonb NOT NULL DEFAULT '{}' CHECK (json_type(spec) = 'object'),
  runtime_ref jsonb CHECK (runtime_ref IS NULL OR json_type(runtime_ref) = 'object'),
  control_epoch bigint NOT NULL DEFAULT 0 CHECK (control_epoch >= 0),
  mode text NOT NULL DEFAULT 'paused' CHECK (mode IN ('paused','agent','owner','transition','uncertain')),
  controller_client_id text,
  native_session_key text,
  native_session_id text,
  native_execution_run_id text,
  automation_grant jsonb CHECK (automation_grant IS NULL OR json_type(automation_grant) = 'object'),
  last_error jsonb CHECK (last_error IS NULL OR json_type(last_error) = 'object'),
  created_at timestamptz NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at timestamptz NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  -- 0011_desktop_lease
  lease_agent_id uuid REFERENCES agents(id),
  lease_granted_at timestamptz,
  -- 0015_host_desktop
  owner_id text NOT NULL REFERENCES auth_user(id),
  singleton boolean NOT NULL DEFAULT true CHECK (singleton),
  CHECK ((native_session_key IS NULL) = (native_session_id IS NULL)),
  CHECK (native_execution_run_id IS NULL OR native_session_id IS NOT NULL),
  CHECK (controller_client_id IS NULL OR length(controller_client_id) BETWEEN 1 AND 64),
  CONSTRAINT desktop_lease_grant CHECK (lease_agent_id IS NULL OR lease_granted_at IS NOT NULL),
  CONSTRAINT installation_desktop_singleton UNIQUE(singleton)
);

CREATE TABLE desktop_operations (
  request_id uuid NOT NULL PRIMARY KEY,
  desktop_id uuid NOT NULL REFERENCES main_desktops(id),
  generation integer NOT NULL CHECK (generation >= 0),
  epoch bigint NOT NULL CHECK (epoch >= 0),
  native_session_key text,
  native_session_id text,
  native_execution_run_id text,
  tool_call_id text,
  action text NOT NULL CHECK (length(action) > 0),
  payload_hash text NOT NULL CHECK ((length(payload_hash)=64 AND payload_hash NOT GLOB '*[^a-f0-9]*')),
  state text NOT NULL DEFAULT 'running' CHECK (state IN ('running','succeeded','failed','cancelled','uncertain')),
  result jsonb,
  error jsonb,
  created_at timestamptz NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  started_at timestamptz NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  completed_at timestamptz,
  updated_at timestamptz NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  CHECK ((native_session_key IS NULL) = (native_session_id IS NULL)),
  CHECK (native_execution_run_id IS NULL OR native_session_id IS NOT NULL),
  CHECK (completed_at IS NULL OR completed_at >= started_at)
);
CREATE INDEX desktop_operations_active ON desktop_operations(desktop_id,generation,epoch) WHERE state IN ('running','uncertain');
CREATE INDEX desktop_operations_execution ON desktop_operations(native_session_key,native_session_id,native_execution_run_id);

CREATE TABLE main_work_links (
  request_id uuid NOT NULL PRIMARY KEY,
  native_session_key text NOT NULL CHECK (length(native_session_key) > 0),
  native_session_id text NOT NULL CHECK (length(native_session_id) > 0),
  native_execution_run_id text NOT NULL CHECK (length(native_execution_run_id) > 0),
  tool_call_id text NOT NULL CHECK (length(tool_call_id) > 0),
  run_id uuid NOT NULL REFERENCES runs(id),
  created_at timestamptz NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX main_work_links_session ON main_work_links(native_session_key,native_session_id,native_execution_run_id);
CREATE INDEX main_work_links_run ON main_work_links(run_id);

CREATE TABLE voice_devices (
  id uuid NOT NULL PRIMARY KEY DEFAULT (lower(hex(randomblob(4)))||'-'||lower(hex(randomblob(2)))||'-4'||substr(lower(hex(randomblob(2))),2)||'-'||substr('89ab',1+(abs(random())%4),1)||substr(lower(hex(randomblob(2))),2)||'-'||lower(hex(randomblob(6)))),
  owner_id text NOT NULL REFERENCES auth_user(id),
  name text NOT NULL CHECK (length(name) BETWEEN 1 AND 100),
  credential_hash text NOT NULL UNIQUE CHECK ((length(credential_hash)=64 AND credential_hash NOT GLOB '*[^a-f0-9]*')),
  credential_expires_at timestamptz NOT NULL,
  revoked_at timestamptz,
  capabilities jsonb NOT NULL DEFAULT '{}' CHECK (json_type(capabilities) = 'object'),
  last_seen timestamptz,
  created_at timestamptz NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at timestamptz NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX voice_devices_owner ON voice_devices(owner_id);

CREATE TABLE voice_pairings (
  id uuid NOT NULL PRIMARY KEY DEFAULT (lower(hex(randomblob(4)))||'-'||lower(hex(randomblob(2)))||'-4'||substr(lower(hex(randomblob(2))),2)||'-'||substr('89ab',1+(abs(random())%4),1)||substr(lower(hex(randomblob(2))),2)||'-'||lower(hex(randomblob(6)))),
  device_code_hash text NOT NULL UNIQUE CHECK ((length(device_code_hash)=64 AND device_code_hash NOT GLOB '*[^a-f0-9]*')),
  user_code_hash text NOT NULL UNIQUE CHECK ((length(user_code_hash)=64 AND user_code_hash NOT GLOB '*[^a-f0-9]*')),
  device_name text NOT NULL CHECK (length(device_name) BETWEEN 1 AND 100),
  expires_at timestamptz NOT NULL,
  approved_owner_id text REFERENCES auth_user(id),
  consumed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  CHECK (expires_at > created_at),
  CHECK (consumed_at IS NULL OR approved_owner_id IS NOT NULL)
);
CREATE INDEX voice_pairings_expiry ON voice_pairings(expires_at) WHERE consumed_at IS NULL;

CREATE TABLE voice_settings (
  singleton boolean NOT NULL PRIMARY KEY DEFAULT true CHECK (singleton),
  owner_id text REFERENCES auth_user(id),
  revision bigint NOT NULL DEFAULT 1 CHECK (revision > 0),
  mode text NOT NULL DEFAULT 'local' CHECK (mode IN ('local','cloud')),
  selected_device_id uuid REFERENCES voice_devices(id),
  session_key text,
  wake_phrase text NOT NULL DEFAULT '헤이 에이전트' CHECK (length(wake_phrase) BETWEEN 1 AND 100),
  cloud_stt text NOT NULL DEFAULT 'scribe_v2' CHECK (cloud_stt = 'scribe_v2'),
  cloud_tts text NOT NULL DEFAULT 'eleven_flash_v2_5' CHECK (cloud_tts = 'eleven_flash_v2_5'),
  cloud_voice_id text,
  local_voice text,
  created_at timestamptz NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at timestamptz NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
INSERT INTO voice_settings(singleton,owner_id) SELECT true,user_id FROM owner_settings WHERE singleton;
INSERT INTO voice_settings(singleton) VALUES (true) ON CONFLICT DO NOTHING;

CREATE TABLE voice_focus (
  singleton boolean NOT NULL PRIMARY KEY DEFAULT true CHECK (singleton),
  epoch bigint NOT NULL DEFAULT 0 CHECK (epoch >= 0),
  state text NOT NULL DEFAULT 'idle' CHECK (state IN ('idle','handoff','web','native','uncertain')),
  lease_id uuid,
  client_id text,
  device_id uuid REFERENCES voice_devices(id),
  auth_session_id text REFERENCES auth_session(id) ON DELETE SET NULL,
  boot_id uuid,
  expires_at timestamptz,
  pending_client_id text,
  -- Independent of authorization: logout/revocation/expiry must not erase physical-stop evidence.
  capture_obligation jsonb CHECK (capture_obligation IS NULL OR json_type(capture_obligation) = 'object'),
  updated_at timestamptz NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  CHECK (client_id IS NULL OR length(client_id) BETWEEN 1 AND 64),
  CHECK (pending_client_id IS NULL OR length(pending_client_id) BETWEEN 1 AND 64),
  CHECK (state <> 'idle' OR capture_obligation IS NULL)
);
INSERT INTO voice_focus(singleton) VALUES (true);

CREATE TABLE voice_turns (
  utterance_id uuid NOT NULL PRIMARY KEY,
  lease_id uuid NOT NULL,
  epoch bigint NOT NULL CHECK (epoch >= 0),
  native_session_key text NOT NULL CHECK (length(native_session_key) > 0),
  native_session_id text NOT NULL CHECK (length(native_session_id) > 0),
  transcript_hash text CHECK ((length(transcript_hash)=64 AND transcript_hash NOT GLOB '*[^a-f0-9]*')),
  native_input_run_id text,
  state text NOT NULL DEFAULT 'transcribing' CHECK (state IN ('transcribing','submitting','accepted','failed','uncertain')),
  created_at timestamptz NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at timestamptz NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  CHECK (state NOT IN ('submitting','accepted') OR transcript_hash IS NOT NULL),
  CHECK (state <> 'accepted' OR native_input_run_id IS NOT NULL)
);
CREATE INDEX voice_turns_session ON voice_turns(native_session_key,native_session_id,native_input_run_id);

CREATE TABLE compute_reservations (
  id uuid NOT NULL PRIMARY KEY DEFAULT (lower(hex(randomblob(4)))||'-'||lower(hex(randomblob(2)))||'-4'||substr(lower(hex(randomblob(2))),2)||'-'||substr('89ab',1+(abs(random())%4),1)||substr(lower(hex(randomblob(2))),2)||'-'||lower(hex(randomblob(6)))),
  -- Final kinds after 0008_main_sandbox, 0012_shell_screen and 0014_docker_compute.
  resource_kind text NOT NULL CONSTRAINT compute_reservations_resource_kind_check CHECK (resource_kind IN ('desktop','sandbox','main','shell-screen','docker')),
  resource_id uuid NOT NULL,
  generation integer NOT NULL CHECK (generation >= 0),
  memory_bytes bigint NOT NULL CHECK (memory_bytes > 0),
  state text NOT NULL DEFAULT 'held' CHECK (state IN ('held','released')),
  created_at timestamptz NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at timestamptz NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  released_at timestamptz,
  CHECK ((state = 'released') = (released_at IS NOT NULL))
);
CREATE UNIQUE INDEX compute_reservations_live ON compute_reservations(resource_kind,resource_id,generation) WHERE state = 'held';

CREATE TABLE main_execution_links (
  native_session_key text NOT NULL CHECK (length(native_session_key) > 0),
  native_session_id text NOT NULL CHECK (length(native_session_id) > 0),
  native_input_run_id text NOT NULL CHECK (length(native_input_run_id) > 0),
  native_execution_run_id text NOT NULL CHECK (length(native_execution_run_id) > 0),
  tool_call_id text NOT NULL CHECK (length(tool_call_id) > 0),
  source text NOT NULL CHECK (source = 'public-tool-event+trusted-bridge'),
  created_at timestamptz NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  PRIMARY KEY (native_session_key,native_session_id,native_input_run_id,native_execution_run_id,tool_call_id)
);
CREATE INDEX main_execution_links_execution ON main_execution_links(native_session_key,native_session_id,native_execution_run_id);

CREATE TABLE main_execution_fences (
  native_session_key text NOT NULL CHECK (length(native_session_key) > 0),
  native_session_id text NOT NULL CHECK (length(native_session_id) > 0),
  native_execution_run_id text NOT NULL CHECK (length(native_execution_run_id) > 0),
  reason text NOT NULL CHECK (length(reason) > 0),
  created_at timestamptz NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  PRIMARY KEY (native_session_key,native_session_id,native_execution_run_id)
);

CREATE TABLE main_input_cancellations (
  session_key text NOT NULL CHECK (length(session_key) > 0),
  session_id text NOT NULL CHECK (length(session_id) > 0),
  native_input_run_id text NOT NULL CHECK (length(native_input_run_id) > 0),
  state text NOT NULL DEFAULT 'pending' CHECK (state IN ('pending','settled','uncertain')),
  created_at timestamptz NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  PRIMARY KEY (session_key,session_id,native_input_run_id)
);

CREATE TABLE main_session_admission_fences (
  session_key text NOT NULL CHECK (length(session_key) > 0),
  session_id text NOT NULL CHECK (length(session_id) > 0),
  reason text NOT NULL CHECK (length(reason) > 0),
  created_at timestamptz NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  PRIMARY KEY (session_key,session_id)
);
