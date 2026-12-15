-- Owner-added library marketplace sources and their normalized catalog snapshots.
-- Installation imports content through immutable resource_versions only; provenance never binds or grants.
CREATE TABLE library_marketplace_sources (
  id uuid NOT NULL PRIMARY KEY,
  kind text NOT NULL CHECK (kind IN ('claude-code','codex','pi')),
  label text NOT NULL CHECK (length(label) BETWEEN 1 AND 100),
  local_path text,
  remote_url text,
  marketplace_name text,
  health text NOT NULL DEFAULT 'unchecked' CHECK (health IN ('unchecked','ok','stale','unreachable','invalid','digest_changed','unsupported')),
  health_detail text,
  catalog_digest text CHECK (catalog_digest IS NULL OR (length(catalog_digest)=64 AND catalog_digest NOT GLOB '*[^a-f0-9]*')),
  last_synced_at timestamptz,
  last_checked_at timestamptz,
  created_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  CHECK ((local_path IS NULL) <> (remote_url IS NULL)),
  -- PostgreSQL LIKE is case-sensitive; SQLite LIKE is not, so the prefixes are compared exactly.
  CHECK (local_path IS NULL OR substr(local_path,1,1) = '/'),
  CHECK (remote_url IS NULL OR substr(remote_url,1,8) = 'https://')
);
CREATE UNIQUE INDEX library_marketplace_sources_location ON library_marketplace_sources(kind, coalesce(local_path, remote_url));

CREATE TABLE library_marketplace_items (
  source_id uuid NOT NULL REFERENCES library_marketplace_sources(id) ON DELETE CASCADE,
  item_key text NOT NULL CHECK (length(item_key) BETWEEN 1 AND 512),
  name text NOT NULL,
  kind text NOT NULL CHECK (kind IN ('skill','prompt','tool','agent_template','extension','plugin')),
  plugin text,
  version text,
  digest text NOT NULL CHECK ((length(digest)=64 AND digest NOT GLOB '*[^a-f0-9]*')),
  category text,
  description text,
  required_permissions text[] NOT NULL DEFAULT '[]',
  installable boolean NOT NULL,
  install_blocker text,
  health text NOT NULL DEFAULT 'ok' CHECK (health IN ('unchecked','ok','stale','unreachable','invalid','digest_changed','unsupported')),
  health_detail text,
  last_checked_at timestamptz,
  synced_at timestamptz NOT NULL,
  PRIMARY KEY (source_id, item_key),
  CHECK (installable = (install_blocker IS NULL))
);
CREATE INDEX library_marketplace_items_category ON library_marketplace_items(category);

-- Current marketplace management link for an imported resource. Detaching never deletes immutable versions.
CREATE TABLE library_marketplace_installs (
  resource_id uuid NOT NULL PRIMARY KEY REFERENCES resources(id),
  source_id uuid REFERENCES library_marketplace_sources(id) ON DELETE SET NULL,
  item_key text NOT NULL,
  state text NOT NULL CHECK (state IN ('installed','detached')),
  updated_by text NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

-- Immutable per-version provenance, retained after the source is removed.
CREATE TABLE library_marketplace_provenance (
  resource_id uuid NOT NULL,
  content_hash text NOT NULL,
  source_kind text NOT NULL CHECK (source_kind IN ('claude-code','codex','pi')),
  source_label text NOT NULL,
  source_location text NOT NULL,
  item_key text NOT NULL,
  category text,
  upstream_digest text NOT NULL CHECK ((length(upstream_digest)=64 AND upstream_digest NOT GLOB '*[^a-f0-9]*')),
  upstream_version text,
  installed_by text NOT NULL,
  installed_at timestamptz NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  PRIMARY KEY (resource_id, content_hash),
  FOREIGN KEY (resource_id, content_hash) REFERENCES resource_versions(resource_id, content_hash)
);

-- Intent recorded before library.publish so an interrupted install (publish committed, provenance not)
-- can be adopted by a retry of the exact same source item instead of colliding forever.
CREATE TABLE library_marketplace_pending (
  kind text NOT NULL CHECK (kind IN ('tool','skill','prompt','agent_template')),
  name text NOT NULL,
  source_id uuid NOT NULL REFERENCES library_marketplace_sources(id) ON DELETE CASCADE,
  item_key text NOT NULL,
  created_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  PRIMARY KEY (kind, name)
);
