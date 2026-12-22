-- aos:compat expand
-- Artifacts of the studio (apps/control/src/studio-store.ts, docs/artifacts.md): pages, documents, slides, sheets … the agent or the owner
-- made. New tables only (zero-downtime safe). The existing `artifacts` table (files of sandbox runs) is another feature and stays as it is.
-- A deleted conversation or run leaves its artifacts: the reference becomes NULL, so an older Control that deletes one works unchanged.
CREATE TABLE studio_artifacts (
 id uuid PRIMARY KEY,
 title text NOT NULL CHECK(length(title) BETWEEN 1 AND 200),
 kind text NOT NULL CHECK(kind IN ('web','code','document','slides','spreadsheet','design','data','whiteboard')),
 session_id uuid REFERENCES native_sessions(id) ON DELETE SET NULL,
 run_id uuid REFERENCES native_runs(id) ON DELETE SET NULL,
 pinned boolean NOT NULL DEFAULT false,
 archived_at timestamptz,
 created_at timestamptz NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
 updated_at timestamptz NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
 opened_at timestamptz,
 current_version integer NOT NULL CHECK(current_version BETWEEN 1 AND 200)
);
CREATE INDEX studio_artifacts_updated ON studio_artifacts(updated_at);
CREATE INDEX studio_artifacts_session ON studio_artifacts(session_id);
CREATE INDEX studio_artifacts_run ON studio_artifacts(run_id);
-- Versions are never changed: the store only inserts them, and deletes them with their artifact. `files`: {path: text}; `size`: UTF-8 bytes.
CREATE TABLE studio_artifact_versions (
 artifact_id uuid NOT NULL REFERENCES studio_artifacts(id) ON DELETE CASCADE,
 version integer NOT NULL CHECK(version BETWEEN 1 AND 200),
 entry text NOT NULL CHECK(length(entry) BETWEEN 1 AND 200),
 files jsonb NOT NULL,
 sha256 text NOT NULL CHECK(length(sha256)=64),
 size integer NOT NULL CHECK(size BETWEEN 0 AND 2097152),
 author text NOT NULL CHECK(author IN ('agent','owner')),
 note text CHECK(note IS NULL OR length(note)<=500),
 created_at timestamptz NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
 PRIMARY KEY(artifact_id,version)
);
