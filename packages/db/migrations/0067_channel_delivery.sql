-- aos:compat expand

-- Only the new Control writes enrollment. A draining older Control can continue to use the shared DB.
ALTER TABLE native_runs ADD COLUMN channel_delivery_version INTEGER NOT NULL DEFAULT 0;
ALTER TABLE native_runs ADD COLUMN channel_live_id TEXT;
ALTER TABLE native_runs ADD COLUMN channel_live_ref TEXT;
ALTER TABLE native_runs ADD COLUMN channel_live_guild TEXT;
CREATE TABLE native_channel_deliveries (
 run_id TEXT PRIMARY KEY REFERENCES native_runs(id) ON DELETE CASCADE,
 platform TEXT NOT NULL CHECK(platform IN ('discord','slack','telegram')),
 ref TEXT NOT NULL,
 finished_at TEXT NOT NULL,
 posted_at INTEGER,
 question TEXT,
 ask TEXT,
 first_id TEXT,
 guild_id TEXT,
 live_id TEXT,
 closed_at INTEGER,
 plan TEXT,
 slot INTEGER NOT NULL DEFAULT 0,
 draft_id TEXT,
 draft_revision INTEGER NOT NULL DEFAULT 0,
 next_at INTEGER NOT NULL DEFAULT 0,
 attempts INTEGER NOT NULL DEFAULT 0,
 claim TEXT,
 lease_until INTEGER NOT NULL DEFAULT 0
);
-- A hand-over or a live-view move can leave more than one progress message for the same run.
CREATE TABLE native_channel_delivery_views (
 run_id TEXT NOT NULL REFERENCES native_runs(id) ON DELETE CASCADE,
 ref TEXT NOT NULL,
 message_id TEXT NOT NULL,
 guild_id TEXT,
 closed_at INTEGER,
 PRIMARY KEY(run_id,ref,message_id)
);
CREATE INDEX native_channel_delivery_views_open ON native_channel_delivery_views(run_id,ref) WHERE closed_at IS NULL;
CREATE INDEX native_channel_delivery_pending ON native_channel_deliveries(platform,finished_at,run_id) WHERE posted_at IS NULL OR (live_id IS NOT NULL AND closed_at IS NULL);
CREATE INDEX native_channel_delivery_eligible ON native_runs(finished_at,id) WHERE channel_delivery_version=1;
CREATE VIEW native_channel_delivery_candidates AS
 SELECT r.id AS run_id,CASE WHEN s.external_ref LIKE 'slack:%' THEN 'slack' WHEN s.external_ref LIKE 'telegram:%' THEN 'telegram' ELSE 'discord' END AS platform,
 s.external_ref AS ref,r.finished_at,
 CASE WHEN s.external_ref=r.channel_live_ref OR substr(s.external_ref,1,instr(s.external_ref,'#')-1)=r.channel_live_ref THEN r.channel_live_id END AS live_id,r.channel_live_guild AS guild_id
 FROM native_runs r JOIN native_sessions s ON s.id=r.session_id
 WHERE r.channel_delivery_version=1 AND r.role='main' AND r.state IN ('succeeded','failed','interrupted','cancelled') AND r.finished_at IS NOT NULL
 AND r.error_code IS NOT 'upgrade_suspended' AND s.channel='discord' AND s.external_ref IS NOT NULL
 AND (instr(s.external_ref,'#')=0 OR s.external_ref LIKE '%#guest:%');
