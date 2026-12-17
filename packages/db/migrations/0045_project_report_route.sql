-- aos:compat expand
-- Report routes (packages/contracts/src/report-route.ts): a project's default place for the reports of its automations and its own
-- notices (a Discord channel or thread, a Telegram chat, a Slack channel), and the name it was checked under when it was set. NULL:
-- the managers' DM, as before. Only additions: an older Control never reads these columns and keeps working.
ALTER TABLE projects ADD COLUMN report_route text CHECK(report_route IS NULL OR length(report_route) BETWEEN 2 AND 100);
ALTER TABLE projects ADD COLUMN report_route_label text CHECK(report_route_label IS NULL OR length(report_route_label) BETWEEN 1 AND 200);
