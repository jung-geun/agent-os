-- The owner's personal activity on this Mac (apps/control/src/activity.ts), recorded only after the owner switched it on in the
-- 활동 app, item by item. One row is a span of the same state: the front app (name, bundle id), optionally its window title and the
-- browser tab's host name, or an idle span (no input for longer than the idle threshold, or the screen locked). Times are epoch
-- milliseconds. Nothing here leaves this Mac: agents read at most a summary, the owner exports or deletes it, and spans older than
-- the retention period are deleted. Keystrokes, screen contents and the clipboard are never recorded.
CREATE TABLE activity_spans (
 id integer PRIMARY KEY,
 started_at integer NOT NULL,
 ended_at integer NOT NULL,
 idle boolean NOT NULL DEFAULT false CHECK (idle IN (0,1)),
 app text CHECK (app IS NULL OR length(app) BETWEEN 1 AND 300),
 bundle_id text CHECK (bundle_id IS NULL OR length(bundle_id) BETWEEN 1 AND 300),
 title text CHECK (title IS NULL OR length(title) BETWEEN 1 AND 300),
 domain text CHECK (domain IS NULL OR length(domain) BETWEEN 1 AND 253),
 CHECK (ended_at >= started_at)
);
CREATE INDEX activity_spans_started ON activity_spans(started_at);
CREATE INDEX activity_spans_ended ON activity_spans(ended_at);
