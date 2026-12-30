-- aos:compat expand
-- One Discord channel per project is its main (orchestrator) conversation, chosen by the owner (project-discord.ts).
-- discord_main=1: discord_channel_id was chosen that way and follows the ordinary channel, user and mention rules; 0: an older link.
-- The conversation the channel had before is kept aside and gets the channel back when the project leaves it.
ALTER TABLE projects ADD COLUMN discord_main integer NOT NULL DEFAULT 0;
ALTER TABLE projects ADD COLUMN discord_channel_name text;
ALTER TABLE projects ADD COLUMN discord_displaced_session text;
ALTER TABLE projects ADD COLUMN discord_displaced_category text;
-- A web task conversation the owner opened as a thread of that channel; it returns to the web when the channel is unlinked.
ALTER TABLE project_sessions ADD COLUMN discord_thread integer NOT NULL DEFAULT 0;
-- Completion lines of workers for the main channel: recorded first, sent once (also after a restart).
CREATE TABLE project_channel_reports (
 id text PRIMARY KEY,
 project_id uuid NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
 channel_id text NOT NULL,
 body text NOT NULL,
 created_at integer NOT NULL,
 sent_at integer
);
CREATE INDEX project_channel_reports_open ON project_channel_reports(created_at) WHERE sent_at IS NULL;
