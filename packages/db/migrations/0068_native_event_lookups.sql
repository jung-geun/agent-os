-- aos:compat expand
-- Only input events participate: model output does not grow the steer-key index.
CREATE INDEX native_events_input_key ON native_events(session_id,json_extract(payload,'$.key'),type)
 WHERE type='run.steered' OR type='run.merged';
CREATE INDEX native_events_resumed ON native_events(json_extract(payload,'$.resumedFrom'),seq DESC)
 WHERE type='run.queued' AND json_extract(payload,'$.resumedFrom') IS NOT NULL;
CREATE INDEX native_events_origin ON native_events(session_id,seq DESC)
 WHERE type IN ('run.queued','run.steered') AND json_extract(payload,'$.origin') IS NOT NULL;
