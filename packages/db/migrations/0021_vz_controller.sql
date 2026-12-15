-- Controller epochs fence stale tabs and pending agent mutations without revoking assignment.
ALTER TABLE vz_sandboxes ADD COLUMN controller text NOT NULL DEFAULT 'agent' CHECK (controller IN ('agent','owner','transition'));
ALTER TABLE vz_sandboxes ADD COLUMN controller_epoch bigint NOT NULL DEFAULT 0 CHECK (controller_epoch >= 0);
