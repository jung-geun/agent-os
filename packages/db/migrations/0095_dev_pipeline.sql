-- aos:compat expand
-- The pipeline is independent of pruned run events, deleted conversations and remote-watch checkpoints.
CREATE TABLE dev_pipeline_events (
 id text PRIMARY KEY,
 kind text NOT NULL,
 at text NOT NULL,
 observed_at text NOT NULL,
 session_id text,
 run_id text,
 repo text,
 request integer,
 sha text,
 details jsonb NOT NULL
);
CREATE INDEX dev_pipeline_time ON dev_pipeline_events(at DESC,id DESC);
CREATE INDEX dev_pipeline_request ON dev_pipeline_events(repo,request) WHERE request IS NOT NULL;
CREATE INDEX dev_pipeline_request_head ON dev_pipeline_events(repo,sha) WHERE request IS NOT NULL;
CREATE INDEX dev_pipeline_commit ON dev_pipeline_events(repo,sha) WHERE kind='commit';
CREATE INDEX dev_pipeline_session ON dev_pipeline_events(session_id,kind) WHERE session_id IS NOT NULL;
