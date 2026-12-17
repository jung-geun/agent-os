-- aos:compat expand
-- Projects steps O3 (cost shown, never capped: owner decision D5) and O4 (periodic checks), docs/orchestrators.md §15. Only additions:
-- an older Control that does not know these columns or the table keeps working (it never reads them; new columns are NULL).
-- check_minutes: the project's own check interval (NULL: projects.checkMinutes, 0: no checks). last_check_at: when the leader last
-- took a due check (ISO text, compared and set in one statement so two generations never take the same check). last_check_outcome:
-- what that check did (started, or why it was skipped). cost_alert_day: the local day the owner was last told that the project's cost
-- passed projects.costAlertUsd (once a day at most).
ALTER TABLE projects ADD COLUMN check_minutes integer CHECK(check_minutes IS NULL OR check_minutes=0 OR check_minutes BETWEEN 30 AND 10080);
ALTER TABLE projects ADD COLUMN last_check_at text CHECK(last_check_at IS NULL OR length(last_check_at) BETWEEN 20 AND 40);
ALTER TABLE projects ADD COLUMN last_check_outcome text CHECK(last_check_outcome IS NULL OR length(last_check_outcome) BETWEEN 1 AND 40);
ALTER TABLE projects ADD COLUMN cost_alert_day text CHECK(cost_alert_day IS NULL OR length(cost_alert_day)=10);
-- Model usage of project conversations and their workers older than the run journal keeps (30 days): summed per session, UTC day,
-- connection and model when the journal drops them, so a project's running total outlives the journal. Written in the same
-- transaction as the journal's pruning (native-agent.ts start), so nothing is counted twice or lost.
CREATE TABLE project_usage_archive (
 project_id uuid NOT NULL REFERENCES projects(id),
 session_id uuid NOT NULL,
 day text NOT NULL CHECK(length(day)=10),
 connection_id text NOT NULL CHECK(length(connection_id) BETWEEN 1 AND 200),
 provider text NOT NULL CHECK(length(provider) BETWEEN 1 AND 200),
 model text NOT NULL CHECK(length(model) BETWEEN 1 AND 256),
 requests integer NOT NULL DEFAULT 0,
 tokens integer NOT NULL DEFAULT 0,
 cost real NOT NULL DEFAULT 0,
 -- The journal cutoff of the pruning that wrote it last: records newer than the newest cutoff are still in the journal.
 archived_before text NOT NULL CHECK(length(archived_before) BETWEEN 20 AND 40),
 PRIMARY KEY(project_id,session_id,day,connection_id,provider,model)
);
CREATE INDEX project_usage_archive_project ON project_usage_archive(project_id,day);
