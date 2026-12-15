-- SQLite adds one column per ALTER TABLE and cannot add a table CHECK: ontology_poll_lease_complete is attached to the last
-- added column (CHECK constraints are table-wide either way).
ALTER TABLE ontology_cursors ADD COLUMN poll_revision integer NOT NULL DEFAULT 1 CHECK (poll_revision>0);
ALTER TABLE ontology_cursors ADD COLUMN poll_reserved_at timestamptz;
ALTER TABLE ontology_cursors ADD COLUMN next_poll_at timestamptz;
ALTER TABLE ontology_cursors ADD COLUMN poll_lease_id uuid;
ALTER TABLE ontology_cursors ADD COLUMN poll_lease_revision integer CHECK (poll_lease_revision>0);
ALTER TABLE ontology_cursors ADD COLUMN poll_lease_until timestamptz
 CONSTRAINT ontology_poll_lease_complete CHECK (
  (poll_lease_id IS NULL AND poll_lease_revision IS NULL AND poll_lease_until IS NULL)
  OR (poll_lease_id IS NOT NULL AND poll_lease_revision IS NOT NULL AND poll_lease_until IS NOT NULL)
 );
UPDATE ontology_cursors AS c SET poll_revision=g.revision FROM ontology_collection_grants g WHERE g.id=c.grant_id;
