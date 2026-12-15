-- Presentation-only cutover. Historical desktop/voice runtime rows remain untouched.
-- The PostgreSQL version used pg_temp.shared_desktop_app/shared_desktop_path and a PL/pgSQL DO block; this is the same
-- one-way conversion as one validation statement plus one UPDATE (idempotent: unchanged documents are not rewritten).
-- App mapping: workspace -> external-agents, linux-computer -> macos-vm, files/voice/voice-call/voice-settings -> retired.

-- RAISE() only works inside triggers: a TEMP trigger refuses a structurally invalid stored document (SQLSTATE P0001).
CREATE TEMP TABLE IF NOT EXISTS aos_shared_desktop_guard(x);
CREATE TEMP TRIGGER IF NOT EXISTS aos_shared_desktop_guard_check BEFORE INSERT ON aos_shared_desktop_guard BEGIN
  SELECT RAISE(ABORT,'P0001: Invalid stored shared desktop presentation') WHERE EXISTS(SELECT 1 FROM settings WHERE key = 'shared-desktop'
    AND (json_type(value,'$.document.windows') <> 'array' OR json_type(value,'$.document.order') <> 'array' OR json_type(value,'$.document.pins') <> 'array'));
END;
INSERT INTO aos_shared_desktop_guard VALUES(1);
DROP TRIGGER temp.aos_shared_desktop_guard_check;
DROP TABLE temp.aos_shared_desktop_guard;

WITH RECURSIVE
stored AS (SELECT value, value->'$.document' AS doc FROM settings WHERE key = 'shared-desktop'),
src AS (
  SELECT CAST(w.key AS integer) AS pos, w.value AS entry, w.value->>'$.app' AS old_app,
    CASE w.value->>'$.app' WHEN 'workspace' THEN 'external-agents' WHEN 'linux-computer' THEN 'macos-vm' WHEN 'files' THEN NULL WHEN 'voice' THEN NULL
      WHEN 'voice-call' THEN NULL WHEN 'voice-settings' THEN NULL ELSE w.value->>'$.app' END AS app
  FROM stored, json_each(stored.doc,'$.windows') AS w
),
-- A renamed window yields to an existing canonical window; then the first window per app wins.
candidates AS (SELECT * FROM src WHERE app IS NOT NULL AND NOT (old_app <> app AND EXISTS(SELECT 1 FROM src canonical WHERE canonical.old_app = src.app))),
accepted AS (SELECT * FROM candidates c WHERE NOT EXISTS(SELECT 1 FROM candidates prior WHERE prior.app = c.app AND prior.pos < c.pos)),
-- split_part(split_part(path,'#',1),'?',1|2)
unhashed AS (SELECT pos, entry, app, entry->>'$.path' AS raw_path,
    CASE WHEN instr(entry->>'$.path','#') > 0 THEN substr(entry->>'$.path',1,instr(entry->>'$.path','#') - 1) ELSE entry->>'$.path' END AS nohash
  FROM accepted),
based AS (SELECT pos, entry, app, raw_path,
    CASE WHEN instr(nohash,'?') > 0 THEN substr(nohash,1,instr(nohash,'?') - 1) ELSE nohash END AS base,
    CASE WHEN instr(nohash,'?') > 0 THEN substr(nohash,instr(nohash,'?') + 1) ELSE '' END AS after_query
  FROM unhashed),
paths AS (SELECT pos, entry, app, raw_path, base,
    CASE WHEN instr(after_query,'?') > 0 THEN substr(after_query,1,instr(after_query,'?') - 1) ELSE after_query END AS query
  FROM based),
-- unnest(string_to_array(query,'&')), including empty parts; an empty query has no parts.
query_parts(pos, rest, part) AS (
  SELECT pos, query || '&', NULL FROM paths WHERE query <> ''
  UNION ALL
  SELECT pos, substr(rest,instr(rest,'&') + 1), substr(rest,1,instr(rest,'&') - 1) FROM query_parts WHERE rest <> ''
),
params AS (SELECT pos, part, CASE WHEN instr(part,'=') > 0 THEN substr(part,1,instr(part,'=') - 1) ELSE part END AS name FROM query_parts WHERE part IS NOT NULL),
-- part ~ '^id=([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}|weak(:|%3A)[0-9a-fA-F]{64})$'
citations AS (SELECT pos, replace(substr(part,4),'%3A',':') AS citation FROM params
  WHERE (length(part) = 39 AND part GLOB 'id=????????-????-????-????-????????????' AND length(replace(substr(part,4),'-','')) = 32 AND replace(substr(part,4),'-','') NOT GLOB '*[^0-9a-fA-F]*')
    OR (length(part) = 72 AND substr(part,1,8) = 'id=weak:' AND substr(part,9) NOT GLOB '*[^0-9a-fA-F]*')
    OR (length(part) = 74 AND substr(part,1,10) = 'id=weak%3A' AND substr(part,11) NOT GLOB '*[^0-9a-fA-F]*')),
rewritten AS (
  SELECT p.pos, p.app, p.entry, p.raw_path,
    CASE p.app
      WHEN 'external-agents' THEN CASE WHEN instr('&' || p.query || '&','&tab=remote&') > 0 AND (SELECT count(*) FROM params q WHERE q.pos = p.pos AND q.name = 'tab') = 1
        THEN '/external-agents?tab=remote' ELSE '/external-agents' END
      WHEN 'macos-vm' THEN '/macos-vm'
      WHEN 'control-panel' THEN CASE WHEN p.base IN ('/agent-settings/desktop','/agent-settings/voice') THEN '/agent-settings' ELSE p.base END
      WHEN 'knowledge' THEN CASE WHEN (SELECT citation FROM citations c WHERE c.pos = p.pos LIMIT 1) IS NOT NULL AND (SELECT count(*) FROM params q WHERE q.pos = p.pos AND q.name = 'id') = 1
        THEN p.base || '?id=' || replace((SELECT citation FROM citations c WHERE c.pos = p.pos LIMIT 1),':','%3A') ELSE p.base END
      ELSE p.base END AS path
  FROM paths p
),
-- The scroll position follows the window only when it belonged to the old path.
windows AS (
  SELECT pos, app, entry->>'$.minimized' AS minimized, json_set(
      CASE WHEN json_type(entry,'$.scroll') IS NOT NULL AND entry->>'$.scroll.path' = raw_path THEN json_set(entry,'$.scroll.path',path) ELSE json_remove(entry,'$.scroll') END,
      '$.app',app,'$.path',path) AS entry
  FROM rewritten
),
order_src AS (
  SELECT CAST(o.key AS integer) AS pos, CASE o.value WHEN 'workspace' THEN 'external-agents' WHEN 'linux-computer' THEN 'macos-vm' WHEN 'files' THEN NULL WHEN 'voice' THEN NULL
    WHEN 'voice-call' THEN NULL WHEN 'voice-settings' THEN NULL ELSE o.value END AS app
  FROM stored, json_each(stored.doc,'$.order') AS o
),
ordering AS (
  SELECT app, 0 AS grp, pos FROM order_src s WHERE app IN (SELECT app FROM windows) AND NOT EXISTS(SELECT 1 FROM order_src e WHERE e.app = s.app AND e.pos < s.pos)
  UNION ALL
  SELECT app, 1, pos FROM windows WHERE app NOT IN (SELECT app FROM order_src WHERE app IN (SELECT app FROM windows))
),
pin_src AS (
  SELECT CAST(p.key AS integer) AS pos, CASE p.value WHEN 'workspace' THEN 'external-agents' WHEN 'linux-computer' THEN 'macos-vm' WHEN 'files' THEN NULL WHEN 'voice' THEN NULL
    WHEN 'voice-call' THEN NULL WHEN 'voice-settings' THEN NULL ELSE p.value END AS app
  FROM stored, json_each(stored.doc,'$.pins') AS p
),
pins AS (SELECT app, pos FROM pin_src s WHERE app IS NOT NULL AND NOT EXISTS(SELECT 1 FROM pin_src e WHERE e.app = s.app AND e.pos < s.pos)),
focus AS (
  SELECT CASE doc->>'$.activeApp' WHEN 'workspace' THEN 'external-agents' WHEN 'linux-computer' THEN 'macos-vm' WHEN 'files' THEN NULL WHEN 'voice' THEN NULL
      WHEN 'voice-call' THEN NULL WHEN 'voice-settings' THEN NULL ELSE doc->>'$.activeApp' END AS requested,
    CASE json_type(doc,'$.showingDesktop') WHEN 'true' THEN 1 WHEN 'false' THEN 0
      WHEN 'text' THEN CASE lower(doc->>'$.showingDesktop') WHEN 'true' THEN 1 WHEN 'false' THEN 0 END END AS showing
  FROM stored
),
-- The most recently ordered non-minimized window takes focus when the requested app is gone or minimized.
fallback AS (SELECT o.app FROM ordering o WHERE EXISTS(SELECT 1 FROM windows w WHERE w.app = o.app AND NOT w.minimized) ORDER BY o.grp DESC, o.pos DESC LIMIT 1),
decided AS (
  SELECT CASE WHEN f.showing THEN NULL
      WHEN f.requested IS NULL OR NOT EXISTS(SELECT 1 FROM windows w WHERE w.app = f.requested AND NOT w.minimized) THEN (SELECT app FROM fallback)
      ELSE f.requested END AS active,
    CASE WHEN f.showing THEN 1
      WHEN f.requested IS NULL OR NOT EXISTS(SELECT 1 FROM windows w WHERE w.app = f.requested AND NOT w.minimized) THEN (SELECT app FROM fallback) IS NULL
      ELSE f.showing END AS showing
  FROM focus f
),
-- Expire only presentation operation receipts: an old app-id batch cannot be retried under the new schema.
next AS (
  SELECT value, json_set(value,
      '$.document',json(json_set(doc,
        '$.windows',json((SELECT json_group_array(json(entry) ORDER BY pos) FROM windows)),
        '$.order',json((SELECT json_group_array(app ORDER BY grp,pos) FROM ordering)),
        '$.pins',json((SELECT json_group_array(app ORDER BY pos) FROM pins)),
        '$.activeApp',(SELECT active FROM decided),
        '$.showingDesktop',json(CASE (SELECT showing FROM decided) WHEN 1 THEN 'true' WHEN 0 THEN 'false' ELSE 'null' END))),
      '$.recent',json('[]')) AS next_value
  FROM stored
)
UPDATE settings SET value = (SELECT next_value FROM next), revision = revision + 1, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')
WHERE key = 'shared-desktop' AND (SELECT json(next_value) IS NOT json(value) FROM next);
