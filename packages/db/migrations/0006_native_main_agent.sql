CREATE TABLE main_agents (
  singleton boolean NOT NULL PRIMARY KEY DEFAULT true CHECK (singleton),
  id uuid NOT NULL UNIQUE DEFAULT (lower(hex(randomblob(4)))||'-'||lower(hex(randomblob(2)))||'-4'||substr(lower(hex(randomblob(2))),2)||'-'||substr('89ab',1+(abs(random())%4),1)||substr(lower(hex(randomblob(2))),2)||'-'||lower(hex(randomblob(6)))),
  upstream_agent_id text NOT NULL UNIQUE DEFAULT 'main' CHECK (upstream_agent_id = 'main'),
  name text NOT NULL DEFAULT 'Main',
  owner_id text NOT NULL REFERENCES auth_user(id),
  created_at timestamptz NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at timestamptz NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

INSERT INTO main_agents(singleton,owner_id)
SELECT true,user_id FROM owner_settings WHERE singleton AND user_id IS NOT NULL;

-- CREATE OR REPLACE FUNCTION aos_setup_invariant(): the triggers that called it are recreated with the new body
-- (checked after every statement, see 0001_foundation.sql).
DROP TRIGGER owner_installation_invariant_insert;
DROP TRIGGER owner_installation_invariant_update;
DROP TRIGGER owner_installation_invariant_delete;
CREATE TRIGGER owner_installation_invariant_insert AFTER INSERT ON owner_settings BEGIN
  SELECT RAISE(ABORT,'23514: completed setup requires one owner and exactly one native main identity') WHERE EXISTS(SELECT 1 FROM owner_settings o WHERE o.singleton AND o.setup_complete AND (o.user_id IS NULL OR (SELECT count(*) FROM main_agents m WHERE m.singleton AND m.owner_id = o.user_id) <> 1));
END;
CREATE TRIGGER owner_installation_invariant_update AFTER UPDATE ON owner_settings BEGIN
  SELECT RAISE(ABORT,'23514: completed setup requires one owner and exactly one native main identity') WHERE EXISTS(SELECT 1 FROM owner_settings o WHERE o.singleton AND o.setup_complete AND (o.user_id IS NULL OR (SELECT count(*) FROM main_agents m WHERE m.singleton AND m.owner_id = o.user_id) <> 1));
END;
CREATE TRIGGER owner_installation_invariant_delete AFTER DELETE ON owner_settings BEGIN
  SELECT RAISE(ABORT,'23514: completed setup requires one owner and exactly one native main identity') WHERE EXISTS(SELECT 1 FROM owner_settings o WHERE o.singleton AND o.setup_complete AND (o.user_id IS NULL OR (SELECT count(*) FROM main_agents m WHERE m.singleton AND m.owner_id = o.user_id) <> 1));
END;

DROP TRIGGER orchestrator_installation_invariant_insert;
DROP TRIGGER orchestrator_installation_invariant_update;
DROP TRIGGER orchestrator_installation_invariant_delete;
CREATE TRIGGER main_installation_invariant_insert AFTER INSERT ON main_agents BEGIN
  SELECT RAISE(ABORT,'23514: completed setup requires one owner and exactly one native main identity') WHERE EXISTS(SELECT 1 FROM owner_settings o WHERE o.singleton AND o.setup_complete AND (o.user_id IS NULL OR (SELECT count(*) FROM main_agents m WHERE m.singleton AND m.owner_id = o.user_id) <> 1));
END;
CREATE TRIGGER main_installation_invariant_update AFTER UPDATE ON main_agents BEGIN
  SELECT RAISE(ABORT,'23514: completed setup requires one owner and exactly one native main identity') WHERE EXISTS(SELECT 1 FROM owner_settings o WHERE o.singleton AND o.setup_complete AND (o.user_id IS NULL OR (SELECT count(*) FROM main_agents m WHERE m.singleton AND m.owner_id = o.user_id) <> 1));
END;
CREATE TRIGGER main_installation_invariant_delete AFTER DELETE ON main_agents BEGIN
  SELECT RAISE(ABORT,'23514: completed setup requires one owner and exactly one native main identity') WHERE EXISTS(SELECT 1 FROM owner_settings o WHERE o.singleton AND o.setup_complete AND (o.user_id IS NULL OR (SELECT count(*) FROM main_agents m WHERE m.singleton AND m.owner_id = o.user_id) <> 1));
END;

INSERT INTO audit_log(principal_id,action,resource_type,resource_id,payload)
SELECT 'system','main.native_cutover','agent',id,json_object('previous_role','orchestrator','history_preserved',json('true')) FROM agents WHERE is_orchestrator;
UPDATE agents SET is_orchestrator = false WHERE is_orchestrator;
DROP INDEX agents_one_active_orchestrator;
-- agents_subagents_only CHECK (NOT is_orchestrator) is declared in 0001_foundation.sql (SQLite cannot add a CHECK later).
UPDATE owner_settings SET setup_complete=true,updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE singleton AND user_id IS NOT NULL;
