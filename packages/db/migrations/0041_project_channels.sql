-- Projects' Discord places (docs/orchestrators.md §11 D4, step O5): a project talks in one Discord text channel (its conversation is bound
-- to it: native_sessions.channel='discord', external_ref=<channel id>), and its workers and hand-overs get posts in the forum
-- "<channel name>-task" of the same category, found or created by the bot. `discord_forum_problem` remembers why there is no forum
-- (the bot may not create channels, the server cannot have forums, the forum was deleted), so the project channel is told only once.
ALTER TABLE projects ADD COLUMN discord_guild_id text CHECK(discord_guild_id IS NULL OR length(discord_guild_id) BETWEEN 5 AND 25);
ALTER TABLE projects ADD COLUMN discord_channel_id text CHECK(discord_channel_id IS NULL OR length(discord_channel_id) BETWEEN 5 AND 25);
ALTER TABLE projects ADD COLUMN discord_forum_id text CHECK(discord_forum_id IS NULL OR length(discord_forum_id) BETWEEN 5 AND 25);
ALTER TABLE projects ADD COLUMN discord_forum_problem text CHECK(discord_forum_problem IS NULL OR discord_forum_problem IN ('denied','unsupported','deleted'));
CREATE UNIQUE INDEX projects_discord_channel ON projects(discord_channel_id) WHERE discord_channel_id IS NOT NULL;
