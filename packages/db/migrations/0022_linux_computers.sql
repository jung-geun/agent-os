-- Independent Linux container computers; retired desktop/voice tables remain inert.
CREATE TABLE linux_computers (
 id uuid NOT NULL PRIMARY KEY,
 spec jsonb NOT NULL,
 container_id text UNIQUE,
 volume_name text UNIQUE NOT NULL,
 image_id text NOT NULL,
 state text NOT NULL DEFAULT 'stopped' CHECK (state IN ('stopped','starting','running','stopping','error')),
 runtime_started_at text,
 error text,
 control_mode text NOT NULL DEFAULT 'agent' CHECK (control_mode IN ('agent','owner','transition')),
 control_epoch integer NOT NULL DEFAULT 0 CHECK (control_epoch >= 0),
 created_at timestamptz NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
 updated_at timestamptz NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE TABLE linux_computer_assignments (
 id uuid NOT NULL PRIMARY KEY,
 sandbox_id uuid NOT NULL REFERENCES linux_computers(id) ON DELETE CASCADE,
 actor jsonb NOT NULL,
 permissions jsonb NOT NULL,
 expires_at timestamptz,
 revoked_at timestamptz,
 used_at timestamptz,
 drained_at timestamptz,
 created_at timestamptz NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
-- linux_computer_assignments_actor (GIN on actor jsonb) is not recreated: SQLite has no GIN index; actor lookups scan.
CREATE INDEX linux_computer_assignments_sandbox ON linux_computer_assignments(sandbox_id);
