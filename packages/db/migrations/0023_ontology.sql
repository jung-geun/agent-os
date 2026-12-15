CREATE TABLE ontology_sources (
 id uuid NOT NULL PRIMARY KEY DEFAULT (lower(hex(randomblob(4)))||'-'||lower(hex(randomblob(2)))||'-4'||substr(lower(hex(randomblob(2))),2)||'-'||substr('89ab',1+(abs(random())%4),1)||substr(lower(hex(randomblob(2))),2)||'-'||lower(hex(randomblob(6)))),
 kind text NOT NULL CHECK (kind IN ('pi','external','control','knowledge')),
 native_id text NOT NULL CHECK (length(native_id) BETWEEN 1 AND 512),
 label text NOT NULL CHECK (length(label) BETWEEN 1 AND 100),
 incarnation text NOT NULL CHECK (length(incarnation)>0),
 owner_id text NOT NULL,
 created_at timestamptz NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
 UNIQUE(kind,native_id)
);
CREATE TABLE ontology_collection_grants (
 id uuid NOT NULL PRIMARY KEY DEFAULT (lower(hex(randomblob(4)))||'-'||lower(hex(randomblob(2)))||'-4'||substr(lower(hex(randomblob(2))),2)||'-'||substr('89ab',1+(abs(random())%4),1)||substr(lower(hex(randomblob(2))),2)||'-'||lower(hex(randomblob(6)))),
 source_id uuid NOT NULL UNIQUE REFERENCES ontology_sources(id),
 revision integer NOT NULL CHECK (revision>0),
 state text NOT NULL DEFAULT 'paused' CHECK (state IN ('active','paused','revoked')),
 -- scope ?& keys and (scope->'evidence_kinds') <@ allowed list: after replacing every allowed JSON string token with X the
 -- minified array must be [] or [X,...,X] (SQLite CHECK constraints cannot use json_each subqueries).
 -- json_type(...) IS NOT NULL is the ?& key test: without it a missing key makes the CHECK NULL, which SQLite (like PostgreSQL) accepts.
 scope jsonb NOT NULL CHECK (json_type(scope)='object'
  AND json_type(scope,'$.agent_ids') IS NOT NULL AND json_type(scope,'$.session_ids') IS NOT NULL AND json_type(scope,'$.evidence_kinds') IS NOT NULL
  AND json_type(scope,'$.agent_ids')='array' AND json_type(scope,'$.session_ids')='array' AND json_type(scope,'$.evidence_kinds')='array'
  AND (replace(replace(replace(replace(replace(replace(scope->'$.evidence_kinds','"pi_message"','X'),'"pi_tool"','X'),'"artifact"','X'),'"external_message"','X'),'"control_activity"','X'),'"knowledge"','X') = '[]'
   OR (replace(replace(replace(replace(replace(replace(scope->'$.evidence_kinds','"pi_message"','X'),'"pi_tool"','X'),'"artifact"','X'),'"external_message"','X'),'"control_activity"','X'),'"knowledge"','X') GLOB '[[]X*]'
    AND replace(substr(replace(replace(replace(replace(replace(replace(scope->'$.evidence_kinds','"pi_message"','X'),'"pi_tool"','X'),'"artifact"','X'),'"external_message"','X'),'"control_activity"','X'),'"knowledge"','X'),2,
     length(replace(replace(replace(replace(replace(replace(scope->'$.evidence_kinds','"pi_message"','X'),'"pi_tool"','X'),'"artifact"','X'),'"external_message"','X'),'"control_activity"','X'),'"knowledge"','X')) - 2),',X','') = 'X'))),
 -- destination_prefix !~ '(^/|\\|(^|/)\.\.?(/|$))': relative, no backslash, no '.' or '..' segment.
 destination_prefix text NOT NULL CHECK (length(destination_prefix)>0 AND NOT (substr(destination_prefix,1,1)='/' OR instr(destination_prefix,'\')>0
  OR ('/' || destination_prefix || '/') GLOB '*/./*' OR ('/' || destination_prefix || '/') GLOB '*/../*')),
 content_retention_days integer NOT NULL CHECK (content_retention_days BETWEEN 1 AND 365),
 external_model_allowed boolean NOT NULL DEFAULT false,
 provider_binding_id text,
 model_id text,
 audience text NOT NULL DEFAULT 'owner' CHECK (audience IN ('owner','scoped')),
 updated_at timestamptz NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
 CHECK (NOT external_model_allowed OR (provider_binding_id IS NOT NULL AND model_id IS NOT NULL)),
 UNIQUE(id,source_id)
);
CREATE TABLE ontology_cursors (
 grant_id uuid NOT NULL PRIMARY KEY REFERENCES ontology_collection_grants(id),
 source_incarnation text NOT NULL,
 last_seq bigint NOT NULL DEFAULT 0 CHECK (last_seq>=0),
 high_water bigint CHECK (high_water>=last_seq),
 "window" jsonb NOT NULL DEFAULT '{}' CHECK (json_type("window")='object'),
 coverage jsonb NOT NULL DEFAULT '{}' CHECK (json_type(coverage)='object'),
 updated_at timestamptz NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE TABLE ontology_observations (
 id uuid NOT NULL PRIMARY KEY DEFAULT (lower(hex(randomblob(4)))||'-'||lower(hex(randomblob(2)))||'-4'||substr(lower(hex(randomblob(2))),2)||'-'||substr('89ab',1+(abs(random())%4),1)||substr(lower(hex(randomblob(2))),2)||'-'||lower(hex(randomblob(6)))),
 source_id uuid NOT NULL REFERENCES ontology_sources(id),
 grant_id uuid NOT NULL REFERENCES ontology_collection_grants(id),
 grant_revision integer NOT NULL CHECK (grant_revision>0),
 source_key text NOT NULL,
 source_incarnation text NOT NULL,
 kind text NOT NULL CHECK (kind IN ('pi_message','pi_tool','artifact','external_message','control_activity','knowledge')),
 actor text NOT NULL,
 normalized_sha256 text NOT NULL CHECK ((length(normalized_sha256)=64 AND normalized_sha256 NOT GLOB '*[^a-f0-9]*')),
 content text CHECK (content IS NULL OR length(CAST(content AS BLOB))<=65536),
 metadata jsonb NOT NULL DEFAULT '{}' CHECK (json_type(metadata)='object'),
 state text NOT NULL CHECK (state IN ('available','quarantined','expired','withdrawn')),
 observed_at timestamptz NOT NULL,
 expires_at timestamptz NOT NULL,
 created_at timestamptz NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
 CHECK (state='available' OR content IS NULL),
 CHECK (expires_at>observed_at),
 FOREIGN KEY(grant_id,source_id) REFERENCES ontology_collection_grants(id,source_id),
 UNIQUE(grant_id,grant_revision,source_incarnation,source_key,normalized_sha256)
);
CREATE INDEX ontology_observations_source ON ontology_observations(source_id,grant_revision);
CREATE INDEX ontology_observations_expiry ON ontology_observations(expires_at) WHERE state IN ('available','quarantined');
CREATE TABLE ontology_jobs (
 id uuid NOT NULL PRIMARY KEY DEFAULT (lower(hex(randomblob(4)))||'-'||lower(hex(randomblob(2)))||'-4'||substr(lower(hex(randomblob(2))),2)||'-'||substr('89ab',1+(abs(random())%4),1)||substr(lower(hex(randomblob(2))),2)||'-'||lower(hex(randomblob(6)))),
 observation_id uuid NOT NULL REFERENCES ontology_observations(id),
 extractor_version text NOT NULL,
 policy_hash text NOT NULL CHECK ((length(policy_hash)=64 AND policy_hash NOT GLOB '*[^a-f0-9]*')),
 state text NOT NULL DEFAULT 'queued' CHECK (state IN ('queued','running','completed','failed','cancelled')),
 lease_until timestamptz,
 attempts integer NOT NULL DEFAULT 0 CHECK (attempts>=0),
 error_code text,
 created_at timestamptz NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
 updated_at timestamptz NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
 UNIQUE(observation_id,extractor_version,policy_hash)
);
CREATE INDEX ontology_jobs_dispatch ON ontology_jobs(state,lease_until,created_at);
CREATE TABLE ontology_candidates (
 id uuid NOT NULL PRIMARY KEY DEFAULT (lower(hex(randomblob(4)))||'-'||lower(hex(randomblob(2)))||'-4'||substr(lower(hex(randomblob(2))),2)||'-'||substr('89ab',1+(abs(random())%4),1)||substr(lower(hex(randomblob(2))),2)||'-'||lower(hex(randomblob(6)))),
 revision integer NOT NULL DEFAULT 1 CHECK (revision>0),
 state text NOT NULL CHECK (state IN ('proposed','review_required','rejected','accepted','disputed','stale','retracted')),
 claim jsonb NOT NULL CHECK (json_type(claim)='object'),
 request_hash text NOT NULL CHECK ((length(request_hash)=64 AND request_hash NOT GLOB '*[^a-f0-9]*')),
 idempotency_key text NOT NULL UNIQUE,
 scope_policy_hash text NOT NULL CHECK ((length(scope_policy_hash)=64 AND scope_policy_hash NOT GLOB '*[^a-f0-9]*')),
 evidence_digest text NOT NULL CHECK ((length(evidence_digest)=64 AND evidence_digest NOT GLOB '*[^a-f0-9]*')),
 extractor_version text NOT NULL,
 model_identity text,
 prompt_sha256 text CHECK (prompt_sha256 IS NULL OR (length(prompt_sha256)=64 AND prompt_sha256 NOT GLOB '*[^a-f0-9]*')),
 publication_operation_id uuid REFERENCES knowledge_operations(id),
 record_id uuid,
 record_revision text CHECK (record_revision IS NULL OR (length(record_revision)=64 AND record_revision NOT GLOB '*[^a-f0-9]*')),
 created_at timestamptz NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
 updated_at timestamptz NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX ontology_candidates_state ON ontology_candidates(state,created_at);
CREATE INDEX ontology_candidates_record ON ontology_candidates(record_id) WHERE record_id IS NOT NULL;
CREATE TABLE ontology_evidence_links (
 candidate_id uuid NOT NULL REFERENCES ontology_candidates(id),
 observation_id uuid NOT NULL REFERENCES ontology_observations(id),
 start_byte integer NOT NULL CHECK (start_byte>=0),
 end_byte integer NOT NULL CHECK (end_byte>start_byte),
 span_sha256 text NOT NULL CHECK ((length(span_sha256)=64 AND span_sha256 NOT GLOB '*[^a-f0-9]*')),
 normalized_sha256 text NOT NULL CHECK ((length(normalized_sha256)=64 AND normalized_sha256 NOT GLOB '*[^a-f0-9]*')),
 locator text NOT NULL,
 PRIMARY KEY(candidate_id,observation_id,start_byte,end_byte)
);
CREATE INDEX ontology_evidence_links_observation ON ontology_evidence_links(observation_id,candidate_id);
CREATE TABLE ontology_review_events (
 id uuid NOT NULL PRIMARY KEY DEFAULT (lower(hex(randomblob(4)))||'-'||lower(hex(randomblob(2)))||'-4'||substr(lower(hex(randomblob(2))),2)||'-'||substr('89ab',1+(abs(random())%4),1)||substr(lower(hex(randomblob(2))),2)||'-'||lower(hex(randomblob(6)))),
 candidate_id uuid NOT NULL REFERENCES ontology_candidates(id),
 candidate_revision integer NOT NULL CHECK (candidate_revision>0),
 actor text NOT NULL,
 decision text NOT NULL CHECK (decision IN ('accept','reject','dispute','retract')),
 request_hash text NOT NULL CHECK ((length(request_hash)=64 AND request_hash NOT GLOB '*[^a-f0-9]*')),
 idempotency_key text NOT NULL UNIQUE,
 created_at timestamptz NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE TRIGGER ontology_review_events_immutable_update BEFORE UPDATE ON ontology_review_events BEGIN SELECT RAISE(ABORT,'55000: ontology review events are immutable'); END;
CREATE TRIGGER ontology_review_events_immutable_delete BEFORE DELETE ON ontology_review_events BEGIN SELECT RAISE(ABORT,'55000: ontology review events are immutable'); END;
CREATE TABLE ontology_dictionary_versions (
 version integer NOT NULL PRIMARY KEY CHECK (version>0),
 manifest_record_id uuid NOT NULL,
 manifest_revision text NOT NULL CHECK ((length(manifest_revision)=64 AND manifest_revision NOT GLOB '*[^a-f0-9]*')),
 manifest jsonb NOT NULL CHECK (json_type(manifest)='object'),
 schema_hash text NOT NULL CHECK ((length(schema_hash)=64 AND schema_hash NOT GLOB '*[^a-f0-9]*')),
 approved_by text NOT NULL,
 idempotency_key text NOT NULL UNIQUE,
 created_at timestamptz NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE TABLE ontology_index_generations (
 id uuid NOT NULL PRIMARY KEY DEFAULT (lower(hex(randomblob(4)))||'-'||lower(hex(randomblob(2)))||'-4'||substr(lower(hex(randomblob(2))),2)||'-'||substr('89ab',1+(abs(random())%4),1)||substr(lower(hex(randomblob(2))),2)||'-'||lower(hex(randomblob(6)))),
 generation bigint NOT NULL UNIQUE CHECK (generation>0),
 state text NOT NULL CHECK (state IN ('building','verified','active','retired','failed')),
 manifest jsonb NOT NULL CHECK (json_type(manifest)='object'),
 checksum text CHECK (checksum IS NULL OR (length(checksum)=64 AND checksum NOT GLOB '*[^a-f0-9]*')),
 error_code text,
 created_at timestamptz NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
 completed_at timestamptz,
 CHECK (state NOT IN ('verified','active') OR (checksum IS NOT NULL AND completed_at IS NOT NULL))
);
CREATE UNIQUE INDEX ontology_one_active_generation ON ontology_index_generations((true)) WHERE state='active';
