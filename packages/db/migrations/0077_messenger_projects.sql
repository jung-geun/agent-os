-- aos:compat expand
-- Discovery and owner choices. Project identity, groups and membership remain in the workspace project spine.
CREATE TABLE project_channel_discovery (
 stable_key text PRIMARY KEY,
 platform text NOT NULL CHECK(platform IN ('discord','slack','telegram')),
 connector_id text NOT NULL,
 team_id text NOT NULL,
 channel_id text NOT NULL,
 name text NOT NULL,
 category text NOT NULL,
 category_id text,
 observed_at real NOT NULL DEFAULT 0,
 present integer NOT NULL DEFAULT 1,
 opted_out integer NOT NULL DEFAULT 0,
 conflict text,
 origin_id uuid REFERENCES project_origins(id) ON DELETE SET NULL,
 telegram_project_id uuid REFERENCES projects(id) ON DELETE SET NULL,
 managed integer NOT NULL DEFAULT 0,
 created_project integer NOT NULL DEFAULT 0,
 last_auto_name text,
 batch_id text
);
CREATE INDEX project_channel_discovery_address ON project_channel_discovery(platform,channel_id,present,opted_out);
CREATE TABLE project_channel_rollout (
 id integer PRIMARY KEY CHECK(id=1),
 state text NOT NULL CHECK(state IN ('pending','active','undone')),
 batch_id text
);
-- Fresh installs and upgrades must both preview before creating or linking.
INSERT INTO project_channel_rollout(id,state) VALUES(1,'pending');
ALTER TABLE project_sessions ADD COLUMN messenger_managed integer NOT NULL DEFAULT 0;
ALTER TABLE project_sessions ADD COLUMN messenger_key text REFERENCES project_channel_discovery(stable_key) ON DELETE SET NULL;
CREATE INDEX project_sessions_messenger_key ON project_sessions(messenger_key);
