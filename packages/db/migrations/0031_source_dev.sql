-- Owner-approved AgentOS source development. No source bytes are stored here: a develop run records only the path->sha256
-- manifest its Pi child received, and a patch references its immutable stored artifact plus bounded per-file summaries.
CREATE TABLE source_dev_runs (
 run_id uuid NOT NULL PRIMARY KEY REFERENCES runs(id),
 agent_id uuid NOT NULL REFERENCES agents(id),
 -- actor ~ '^main:external:[0-9a-f-]{36}$'
 actor text NOT NULL CHECK(length(actor) = 50 AND substr(actor,1,14) = 'main:external:' AND substr(actor,15) NOT GLOB '*[^0-9a-f-]*'),
 root_path text NOT NULL CHECK(substr(root_path,1,1) = '/'),
 base_manifest_hash text NOT NULL CHECK((length(base_manifest_hash)=64 AND base_manifest_hash NOT GLOB '*[^a-f0-9]*')),
 manifest jsonb NOT NULL,
 file_count integer NOT NULL CHECK(file_count BETWEEN 1 AND 10000),
 total_bytes bigint NOT NULL CHECK(total_bytes>=0),
 excluded jsonb NOT NULL,
 created_at timestamptz NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX source_dev_runs_actor ON source_dev_runs(actor,created_at DESC);
-- approved = owner approved and the apply is in progress; rolling_back = an owner rollback is in progress. A crash leaves either
-- state behind; startup reports it as uncertain (or failed when no source write had started) and never replays it.
CREATE TABLE source_patches (
 id uuid NOT NULL PRIMARY KEY,
 run_id uuid NOT NULL REFERENCES source_dev_runs(run_id),
 artifact_id uuid NOT NULL UNIQUE REFERENCES artifacts(id),
 proposer jsonb NOT NULL,
 root_path text NOT NULL CHECK(substr(root_path,1,1) = '/'),
 base_manifest_hash text NOT NULL CHECK((length(base_manifest_hash)=64 AND base_manifest_hash NOT GLOB '*[^a-f0-9]*')),
 patch_hash text NOT NULL CHECK((length(patch_hash)=64 AND patch_hash NOT GLOB '*[^a-f0-9]*')),
 files jsonb NOT NULL,
 summary text CHECK(summary IS NULL OR length(summary)<=2000),
 state text NOT NULL DEFAULT 'pending' CHECK(state IN ('pending','approved','rejected','applied','failed','rolled_back','rolling_back','expired','uncertain')),
 created_at timestamptz NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
 expires_at timestamptz NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now','+24 hours')),
 decided_by text,
 decided_at timestamptz,
 skip_verification boolean NOT NULL DEFAULT false,
 result jsonb,
 CHECK(expires_at<=strftime('%Y-%m-%dT%H:%M:%fZ',created_at,'+24 hours')),
 CHECK(state IN ('pending','expired') OR (decided_by IS NOT NULL AND decided_at IS NOT NULL))
);
-- Single flight: at most one apply or rollback touches any source root at a time, across processes.
CREATE UNIQUE INDEX source_patches_single_flight ON source_patches((true)) WHERE state IN ('approved','rolling_back');
CREATE INDEX source_patches_recent ON source_patches(created_at DESC);
