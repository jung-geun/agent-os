-- aos:compat expand
-- Where a conversation cloned from another installation came from (agentos remote clone, native-session-clone.ts), so the same
-- conversation is not copied twice without the owner asking. A new table only: an older Control never reads it.
CREATE TABLE native_remote_clones (
 session_id uuid PRIMARY KEY REFERENCES native_sessions(id) ON DELETE CASCADE,
 origin_install text NOT NULL CHECK(length(origin_install) BETWEEN 1 AND 64),
 origin_session_id uuid NOT NULL,
 remote_name text NOT NULL CHECK(length(remote_name) BETWEEN 1 AND 64),
 cloned_at timestamptz NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX native_remote_clones_origin ON native_remote_clones(origin_install,origin_session_id);
