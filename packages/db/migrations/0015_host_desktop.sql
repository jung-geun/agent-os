-- Retain historical Main links while owning the installation computer directly.
-- main_id nullability, owner_id NOT NULL, singleton and installation_desktop_singleton are declared in
-- 0007_desktop_voice_workspace.sql (SQLite cannot alter them later); the historical backfill keeps its meaning.
UPDATE main_desktops AS d SET owner_id=m.owner_id FROM main_agents m WHERE m.id=d.main_id;

-- Completed setup requires a real owner, not a managed daemon or its storage identity.
-- CREATE OR REPLACE FUNCTION aos_setup_invariant(): recreate the owner_settings triggers with the new body.
DROP TRIGGER owner_installation_invariant_insert;
DROP TRIGGER owner_installation_invariant_update;
DROP TRIGGER owner_installation_invariant_delete;
CREATE TRIGGER owner_installation_invariant_insert AFTER INSERT ON owner_settings BEGIN
  SELECT RAISE(ABORT,'23514: completed setup requires one installation owner') WHERE EXISTS(SELECT 1 FROM owner_settings WHERE singleton AND setup_complete AND user_id IS NULL);
END;
CREATE TRIGGER owner_installation_invariant_update AFTER UPDATE ON owner_settings BEGIN
  SELECT RAISE(ABORT,'23514: completed setup requires one installation owner') WHERE EXISTS(SELECT 1 FROM owner_settings WHERE singleton AND setup_complete AND user_id IS NULL);
END;
CREATE TRIGGER owner_installation_invariant_delete AFTER DELETE ON owner_settings BEGIN
  SELECT RAISE(ABORT,'23514: completed setup requires one installation owner') WHERE EXISTS(SELECT 1 FROM owner_settings WHERE singleton AND setup_complete AND user_id IS NULL);
END;
DROP TRIGGER main_installation_invariant_insert;
DROP TRIGGER main_installation_invariant_update;
DROP TRIGGER main_installation_invariant_delete;
