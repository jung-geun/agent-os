-- aos:compat expand
CREATE TABLE collaboration_shares (
  session_id text NOT NULL REFERENCES native_sessions(id) ON DELETE CASCADE,
  member_id text NOT NULL REFERENCES collaboration_members(user_id) ON DELETE CASCADE,
  revision text NOT NULL,
  mode text NOT NULL CHECK(mode IN ('watch','copy')),
  PRIMARY KEY(session_id,member_id)
);
CREATE INDEX collaboration_shares_member ON collaboration_shares(member_id);

-- This is readable history only, not a native session or continuation context.
CREATE TABLE collaboration_copies (
  id text PRIMARY KEY,
  member_id text NOT NULL REFERENCES collaboration_members(user_id) ON DELETE CASCADE,
  title text NOT NULL,
  messages jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX collaboration_copies_member ON collaboration_copies(member_id,created_at);
