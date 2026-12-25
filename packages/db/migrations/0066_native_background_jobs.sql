-- aos:compat expand

-- Background jobs of native runs, recorded before their work starts so a restart, update, crash or reboot loses none
-- (apps/control/src/native-durable-jobs.ts). Older releases never read this table. Arguments carry secret placeholders only.
CREATE TABLE native_background_jobs (
 id text PRIMARY KEY,
 job_id text NOT NULL,
 run_id uuid NOT NULL,
 session_id uuid NOT NULL REFERENCES native_sessions(id) ON DELETE CASCADE,
 conversation_id uuid NOT NULL,
 tool text NOT NULL,
 tool_call_id text NOT NULL,
 label text NOT NULL,
 args text NOT NULL,
 requester text,
 spec text NOT NULL DEFAULT '{}',
 on_restart text NOT NULL DEFAULT 'report',
 state text NOT NULL,
 result text,
 recovered integer NOT NULL DEFAULT 0,
 reruns integer NOT NULL DEFAULT 0,
 history text NOT NULL DEFAULT '[]',
 owner text,
 lease_until text,
 delivery_key text,
 delivered_at text,
 started_at text NOT NULL,
 finished_at text
);
CREATE INDEX native_background_jobs_open ON native_background_jobs(delivered_at,state);
CREATE INDEX native_background_jobs_session ON native_background_jobs(session_id);
CREATE INDEX native_background_jobs_owner ON native_background_jobs(owner,state);
