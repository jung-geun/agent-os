ALTER TABLE sessions ADD COLUMN native_checkpoint jsonb;
-- PostgreSQL's whole-row comparison (NEW IS DISTINCT FROM OLD) covered the new column automatically; SQLite lists columns.
DROP TRIGGER sessions_guard_update;
CREATE TRIGGER sessions_guard_update BEFORE UPDATE ON sessions BEGIN
  SELECT RAISE(ABORT,'23514: session harness must match pinned profile') WHERE (SELECT profile->>'harness' FROM agent_versions WHERE agent_id = NEW.agent_id AND version = NEW.profile_version) IS NOT NEW.harness;
  SELECT RAISE(ABORT,'23514: session identity, pinned profile and closed state are immutable')
  WHERE (NEW.id,NEW.agent_id,NEW.profile_version,NEW.harness,NEW.created_by,NEW.created_at) IS NOT (OLD.id,OLD.agent_id,OLD.profile_version,OLD.harness,OLD.created_by,OLD.created_at)
    OR (OLD.native_session_id IS NOT NULL AND NEW.native_session_id IS NOT OLD.native_session_id)
    OR (OLD.native_state_path IS NOT NULL AND NEW.native_state_path IS NOT OLD.native_state_path)
    OR (OLD.state = 'closed' AND (NEW.id,NEW.agent_id,NEW.profile_version,NEW.harness,NEW.native_session_id,NEW.native_state_path,NEW.state,NEW.created_by,NEW.created_at,NEW.closed_at,NEW.native_checkpoint)
      IS NOT (OLD.id,OLD.agent_id,OLD.profile_version,OLD.harness,OLD.native_session_id,OLD.native_state_path,OLD.state,OLD.created_by,OLD.created_at,OLD.closed_at,OLD.native_checkpoint));
END;
