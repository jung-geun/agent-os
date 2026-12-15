-- Preserve every historical record and physical-obligation marker. This migration
-- is intentionally refused until the old release has settled its owned effectors.
-- RAISE() only works inside triggers, so a TEMP trigger performs the PL/pgSQL DO block's refusals (SQLSTATE P0001).
-- result->>'x' IS DISTINCT FROM 'true' (PostgreSQL text) is true unless x is JSON true or the string "true".
CREATE TEMP TABLE IF NOT EXISTS aos_retire_guard(x);
CREATE TEMP TRIGGER IF NOT EXISTS aos_retire_guard_check BEFORE INSERT ON aos_retire_guard BEGIN
  SELECT RAISE(ABORT,'P0001: Voice retirement refused: physical capture or speech settlement is unknown; original custody retained')
  WHERE NOT EXISTS (SELECT 1 FROM voice_focus WHERE singleton AND state='idle' AND capture_obligation IS NULL AND lease_id IS NULL AND client_id IS NULL AND pending_client_id IS NULL)
    OR EXISTS (SELECT 1 FROM voice_turns WHERE state IN ('transcribing','submitting'))
    OR EXISTS (SELECT 1 FROM settings WHERE key='voice-restore-uncertain');
  SELECT RAISE(ABORT,'P0001: Linux desktop retirement refused: active or unknown input/runtime obligations retained')
  WHERE EXISTS (SELECT 1 FROM main_desktops WHERE desired<>'stopped' OR observed NOT IN ('unallocated','stopped') OR mode<>'paused' OR controller_client_id IS NOT NULL OR automation_grant IS NOT NULL OR lease_agent_id IS NOT NULL)
    OR EXISTS (SELECT 1 FROM desktop_operations WHERE state='running' OR (state='uncertain' AND action IN ('desktop.file.import','desktop.file.upload')
      AND NOT coalesce(json_type(result,'$.fileOperationSettled') = 'true' OR (json_type(result,'$.fileOperationSettled') = 'text' AND result->>'$.fileOperationSettled' = 'true'),0)
      AND NOT coalesce(json_type(result,'$.physicalStopConfirmed') = 'true' OR (json_type(result,'$.physicalStopConfirmed') = 'text' AND result->>'$.physicalStopConfirmed' = 'true'),0)))
    OR EXISTS (SELECT 1 FROM compute_reservations WHERE resource_kind='desktop' AND state='held');
END;
INSERT INTO aos_retire_guard VALUES(1);
DROP TRIGGER temp.aos_retire_guard_check;
DROP TABLE temp.aos_retire_guard;
