-- aos:compat expand
-- One compact measurement per logical request, not per journal message or text delta.
CREATE TABLE native_dashboard_measurements (
 run_id text NOT NULL,
 kind text NOT NULL,
 request_id text NOT NULL,
 seq integer NOT NULL,
 at text NOT NULL,
 provider text NOT NULL,
 model text NOT NULL,
 name text NOT NULL,
 reason text NOT NULL,
 input integer NOT NULL,
 cached integer NOT NULL,
 output integer NOT NULL,
 tokens integer NOT NULL,
 duration integer,
 cost real,
 PRIMARY KEY (run_id,kind,request_id)
) WITHOUT ROWID;
CREATE INDEX native_runs_dashboard_finished ON native_runs(finished_at) WHERE finished_at IS NOT NULL;
CREATE INDEX native_dashboard_tool_runs ON native_dashboard_measurements(name,run_id) WHERE kind='tool';
CREATE INDEX native_dashboard_measurements_at ON native_dashboard_measurements(at);
CREATE UNIQUE INDEX native_dashboard_measurements_event ON native_dashboard_measurements(seq,run_id,at);
CREATE TABLE native_dashboard_backfill (id integer PRIMARY KEY CHECK(id=1), cursor integer NOT NULL, cursor_run text, cursor_at text);
INSERT INTO native_dashboard_backfill(id,cursor) VALUES(1,0);

CREATE VIEW native_dashboard_measurement_source AS
WITH events AS (
 SELECT e.*, CASE WHEN e.type<>'tool.result' AND json_type(e.payload,'$.reply')='object' THEN json_extract(e.payload,'$.reply') END AS reply,
   json_extract(e.payload,'$.toolCallId') AS call,
   json_extract(e.payload,'$.turns') AS turns
 FROM native_events e WHERE e.type IN ('run.usage','run.aux_reply','tool.result') AND json_valid(e.payload)
), fields AS (
 SELECT *,json_extract(reply,'$.turn') AS turn,json_extract(reply,'$.stopReason') AS stop,
 coalesce(json_extract(reply,'$.tokens.total'),coalesce(json_extract(reply,'$.tokens.input'),0)+coalesce(json_extract(reply,'$.tokens.cacheRead'),0)+coalesce(json_extract(reply,'$.tokens.cacheWrite'),0)+coalesce(json_extract(reply,'$.tokens.output'),0)) AS reply_tokens
  ,CASE WHEN type='run.usage' AND reply IS NULL THEN coalesce((
    SELECT max(seq) FROM native_events step WHERE step.run_id=events.run_id AND step.type='run.started' AND step.seq<events.seq),0) END AS phase
 FROM events
)
SELECT run_id, CASE type WHEN 'tool.result' THEN 'tool' WHEN 'run.aux_reply' THEN 'aux' ELSE 'model' END AS kind,
 CASE WHEN type='tool.result' THEN coalesce(nullif(call,''),'event:'||seq||':'||created_at)
      WHEN type='run.usage' THEN CASE WHEN turn IS NOT NULL THEN 'turn:'||turn ELSE 'legacy:'||phase||':'||turns END
      ELSE coalesce(json_extract(payload,'$.requestId'),'event:'||seq||':'||created_at) END AS request_id,
 seq,created_at AS at,coalesce(CASE WHEN type<>'tool.result' THEN json_extract(reply,'$.provider') END,'') AS provider,coalesce(CASE WHEN type<>'tool.result' THEN json_extract(reply,'$.model') END,'') AS model,
 coalesce(CASE WHEN type='tool.result' THEN json_extract(payload,'$.name') ELSE json_extract(reply,'$.name') END,'') AS name,
 CASE WHEN type='tool.result' THEN CASE
   WHEN json_extract(payload,'$.permissionRefused')=1 THEN 'permission_refused'
   WHEN json_extract(payload,'$.isError')=1 OR json_extract(payload,'$.mcpFailed')=1 OR json_extract(payload,'$.externalFailed')=1 OR coalesce(json_extract(payload,'$.exitCode'),0)<>0 THEN 'tool_error' ELSE '' END
 WHEN stop IN ('error','aborted','length') THEN coalesce(json_extract(payload,'$.errorCode'),stop) ELSE '' END AS reason,
 coalesce(json_extract(reply,'$.tokens.input'),0) AS input,
 coalesce(json_extract(reply,'$.tokens.cacheRead'),0) AS cached,
 coalesce(json_extract(reply,'$.tokens.output'),0) AS output,
 CASE WHEN type='run.usage' AND reply IS NULL THEN max(0,coalesce(json_extract(payload,'$.totalTokens'),0)-coalesce((
   SELECT json_extract(p.payload,'$.totalTokens') FROM native_events p WHERE p.run_id=e.run_id AND p.type='run.usage'
      AND p.seq<e.seq AND p.seq>e.phase AND json_extract(p.payload,'$.turns')<e.turns ORDER BY p.seq DESC LIMIT 1),0)) ELSE reply_tokens END AS tokens,
 CASE WHEN type='tool.result' THEN json_extract(payload,'$.durationMs') ELSE json_extract(reply,'$.durationMs') END AS duration,
 json_extract(payload,'$.estimatedCost') AS cost
FROM fields e
WHERE (type='tool.result' OR reply IS NOT NULL OR turns>0)
-- Forks copy the working transcript; that copy did not make any new requests.
AND NOT EXISTS (
 SELECT 1 FROM native_sessions s JOIN native_runs r ON r.id=e.run_id WHERE s.id=e.session_id
 AND (r.created_at<s.created_at OR (s.forked_from_session_id IS NOT NULL AND e.created_at<s.created_at))
);

-- Exact latency histogram and sums per UTC minute. Every integer timezone offset has an exact midnight
-- boundary at a minute. Reads use the indexed journal of measurements only for the current partial minute.
CREATE TABLE native_dashboard_usage_minutes (
 minute text NOT NULL,
 kind text NOT NULL,
 provider text NOT NULL,
 model text NOT NULL,
 name text NOT NULL,
 reason text NOT NULL,
 duration integer NOT NULL,
 n integer NOT NULL,
 input integer NOT NULL,
 cached integer NOT NULL,
 output integer NOT NULL,
 tokens integer NOT NULL,
 cost real,
 PRIMARY KEY(minute,kind,provider,model,name,reason,duration)
) WITHOUT ROWID;
