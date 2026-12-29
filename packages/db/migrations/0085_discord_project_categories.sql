-- aos:compat expand
-- Keep the old channel link and its history until the owner enables category linking.
ALTER TABLE projects ADD COLUMN discord_category_id text CHECK(discord_category_id IS NULL OR length(discord_category_id) BETWEEN 5 AND 25);
CREATE INDEX projects_discord_category ON projects(discord_category_id) WHERE discord_category_id IS NOT NULL;
CREATE TABLE project_discord_category_consent (id integer PRIMARY KEY CHECK(id=1));
ALTER TABLE project_channel_rollout ADD COLUMN discord_categories_approved integer NOT NULL DEFAULT 0;
ALTER TABLE project_channel_rollout ADD COLUMN discord_category_batch_id text;
CREATE INDEX project_channel_discovery_category ON project_channel_discovery(platform,connector_id,team_id,category_id);
