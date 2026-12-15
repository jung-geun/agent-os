-- VZ state is independent of retired Main and Docker sandbox records.
CREATE TABLE vz_golden_images (
 id uuid NOT NULL PRIMARY KEY,
 metadata jsonb NOT NULL,
 created_at timestamptz NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE TABLE vz_sandboxes (
 id uuid NOT NULL PRIMARY KEY,
 golden_id uuid NOT NULL REFERENCES vz_golden_images(id),
 spec jsonb NOT NULL,
 state text NOT NULL CHECK (state IN ('stopped','starting','running','stopping','error')),
 slot_reserved boolean NOT NULL DEFAULT false,
 process_identity jsonb,
 ip_address inet,
 started_at timestamptz,
 error text,
 created_at timestamptz NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
 updated_at timestamptz NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
 CHECK (process_identity IS NULL OR slot_reserved)
);
CREATE INDEX vz_sandboxes_reserved ON vz_sandboxes(slot_reserved) WHERE slot_reserved;
CREATE TABLE vz_sandbox_leases (
 id uuid NOT NULL PRIMARY KEY,
 sandbox_id uuid NOT NULL REFERENCES vz_sandboxes(id) ON DELETE CASCADE,
 actor jsonb NOT NULL,
 permissions jsonb NOT NULL,
 -- 0020_vz_persistent_leases: NULL is an owner-approved persistent assignment (SQLite cannot drop NOT NULL later).
 expires_at timestamptz,
 revoked_at timestamptz,
 created_at timestamptz NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX vz_sandbox_leases_active ON vz_sandbox_leases(sandbox_id,expires_at) WHERE revoked_at IS NULL;
