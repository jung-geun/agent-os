-- aos:compat expand
CREATE TABLE collaboration_tui_devices (
  id text PRIMARY KEY,
  member_id text NOT NULL REFERENCES collaboration_members(user_id) ON DELETE CASCADE,
  login_epoch integer NOT NULL,
  label text NOT NULL,
  digest text NOT NULL UNIQUE,
  expires_at timestamptz NOT NULL
);
CREATE INDEX collaboration_tui_devices_member ON collaboration_tui_devices(member_id);
