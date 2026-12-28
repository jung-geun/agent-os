-- aos:compat expand
-- Membership does not change owner_settings or any owner invariant.
CREATE TABLE collaboration_members (
  user_id text PRIMARY KEY REFERENCES auth_user(id) ON DELETE CASCADE,
  enabled boolean NOT NULL DEFAULT true,
  login_epoch integer NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE TABLE collaboration_invites (
  digest text PRIMARY KEY,
  name text NOT NULL,
  expires_at timestamptz NOT NULL,
  used_at timestamptz
);
