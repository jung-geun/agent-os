-- aos:compat expand
-- Sharing an artifact by link with signed-in viewers (apps/control/src/studio-shares.ts, docs/artifacts.md "Sharing"). New tables only
-- (zero-downtime safe). Nothing here refers to auth_user or auth_session: a viewer account can never be, or be linked to, the owner's.
-- Deleting an artifact (also by an older Control) removes its shares; disabling or deleting a viewer removes the sessions.
CREATE TABLE studio_viewers (
 id uuid PRIMARY KEY,
 login text NOT NULL UNIQUE CHECK(length(login) BETWEEN 3 AND 120 AND login=lower(login)),
 -- NULL until the invited person has set one. The same salted hash as the owner's password, never the password.
 password text CHECK(password IS NULL OR length(password) BETWEEN 40 AND 400),
 disabled_at timestamptz,
 last_sign_in_at timestamptz,
 created_at timestamptz NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
-- One-time invite links. Only the SHA-256 of the token; the row is deleted when it is used or replaced.
CREATE TABLE studio_viewer_invites (
 viewer_id uuid PRIMARY KEY REFERENCES studio_viewers(id) ON DELETE CASCADE,
 token_hash text NOT NULL UNIQUE CHECK(length(token_hash)=64 AND token_hash NOT GLOB '*[^a-f0-9]*'),
 created_at timestamptz NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
 expires_at timestamptz NOT NULL
);
CREATE TABLE studio_viewer_sessions (
 id uuid PRIMARY KEY,
 viewer_id uuid NOT NULL REFERENCES studio_viewers(id) ON DELETE CASCADE,
 token_hash text NOT NULL UNIQUE CHECK(length(token_hash)=64 AND token_hash NOT GLOB '*[^a-f0-9]*'),
 created_at timestamptz NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
 seen_at timestamptz NOT NULL,
 expires_at timestamptz NOT NULL
);
CREATE INDEX studio_viewer_sessions_viewer ON studio_viewer_sessions(viewer_id);
-- An artifact is shared while it has a row that is not revoked. Switching sharing on again makes a new row, so an old link stays dead.
CREATE TABLE studio_shares (
 id uuid PRIMARY KEY,
 artifact_id uuid NOT NULL REFERENCES studio_artifacts(id) ON DELETE CASCADE,
 -- NULL: the newest version.
 version integer CHECK(version IS NULL OR version BETWEEN 1 AND 200),
 expires_at timestamptz,
 revoked_at timestamptz,
 created_at timestamptz NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE UNIQUE INDEX studio_shares_active ON studio_shares(artifact_id) WHERE revoked_at IS NULL;
CREATE TABLE studio_share_viewers (
 share_id uuid NOT NULL REFERENCES studio_shares(id) ON DELETE CASCADE,
 viewer_id uuid NOT NULL REFERENCES studio_viewers(id) ON DELETE CASCADE,
 PRIMARY KEY(share_id,viewer_id)
);
CREATE INDEX studio_share_viewers_viewer ON studio_share_viewers(viewer_id);
-- The owner's access log: bounded by age and number (studio-shares.ts). The viewer's name is a copy, so a deleted account stays readable.
CREATE TABLE studio_share_log (
 id integer PRIMARY KEY AUTOINCREMENT,
 at timestamptz NOT NULL,
 type text NOT NULL CHECK(type IN ('sign-in','sign-in-failed','sign-in-locked','sign-out','password-set','opened','refused')),
 viewer text CHECK(viewer IS NULL OR length(viewer)<=120),
 artifact_id uuid,
 address text NOT NULL CHECK(length(address)<=60)
);
CREATE INDEX studio_share_log_artifact ON studio_share_log(artifact_id,id);
