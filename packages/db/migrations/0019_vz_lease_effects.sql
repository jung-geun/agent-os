-- Read-only or unused leases must never shut down an owner's unrelated guest work.
-- A used effect remains pending until authoritative VM shutdown joins, including across Control restart.
ALTER TABLE vz_sandbox_leases ADD COLUMN used_at timestamptz;
ALTER TABLE vz_sandbox_leases ADD COLUMN drained_at timestamptz;
CREATE INDEX vz_sandbox_leases_pending_drain ON vz_sandbox_leases(sandbox_id) WHERE used_at IS NOT NULL AND drained_at IS NULL;
