-- aos:compat expand
-- Session management (native-session-admin.ts): pin, archive and read-only share links. New nullable columns and a new table only
-- (zero-downtime safe). An older Control never reads them: during a zero-downtime update it lists pinned/archived conversations as plain ones.
ALTER TABLE native_sessions ADD COLUMN pinned_at text CHECK(pinned_at IS NULL OR length(pinned_at) BETWEEN 20 AND 30);
ALTER TABLE native_sessions ADD COLUMN archived_at text CHECK(archived_at IS NULL OR length(archived_at) BETWEEN 20 AND 30);
-- A read-only share link of one conversation (off by default; the owner turns sharing on). Only the hash of the token is kept.
CREATE TABLE native_share_links (
 id uuid PRIMARY KEY,
 session_id uuid NOT NULL REFERENCES native_sessions(id),
 token_hash text NOT NULL UNIQUE CHECK(length(token_hash)=64),
 created_at timestamptz NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
 expires_at text NOT NULL CHECK(length(expires_at) BETWEEN 20 AND 30),
 revoked_at text
);
CREATE INDEX native_share_links_session ON native_share_links(session_id,created_at);
