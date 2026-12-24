-- aos:compat expand

-- Content inbox only: no native run, prompt, event, approval, or connector mirror.
CREATE TABLE native_forwarded_content (
 delivery_id text PRIMARY KEY,
 session_id uuid NOT NULL REFERENCES native_sessions(id) ON DELETE CASCADE,
 content text NOT NULL,
 created_at text NOT NULL
);
CREATE INDEX native_forwarded_content_session ON native_forwarded_content(session_id,created_at);
-- Claim before connector I/O. An ambiguous send is never automatically retried.
CREATE TABLE automation_forward_claims (
 id text PRIMARY KEY,
 created_at text NOT NULL
);
