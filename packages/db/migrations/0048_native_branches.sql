-- aos:compat expand
-- Conversation branches (native-branch.ts): fork, rewind and edit-and-resend of a main conversation, and the file checkpoints that let
-- a rewind also put back what the agent's own write_file/edit_file changed. New tables and nullable columns only (zero-downtime safe).
-- A fork is a new console conversation that copied another one up to a run: where it came from. Not parent_session_id, which is the
-- sub-agent tree (a fork is a main conversation of its own).
ALTER TABLE native_sessions ADD COLUMN forked_from_session_id uuid REFERENCES native_sessions(id);
ALTER TABLE native_sessions ADD COLUMN forked_from_run_id uuid REFERENCES native_runs(id);
-- A rewind hides the runs from the chosen message on (they stay, folded, and can be brought back); rewind_id groups one rewind.
-- An older Control never reads these columns: during a zero-downtime update it shows such runs unfolded, and its next run starts
-- from the transcript the rewind already cut.
ALTER TABLE native_runs ADD COLUMN rewound_at text CHECK(rewound_at IS NULL OR length(rewound_at) BETWEEN 20 AND 30);
ALTER TABLE native_runs ADD COLUMN rewind_id uuid;
CREATE INDEX native_runs_rewind ON native_runs(rewind_id) WHERE rewind_id IS NOT NULL;
-- One rewind: the branch it set aside. `anchor_run_id` is the last message kept before it (NULL: the start of the conversation), so
-- branches that grew from the same place are siblings (edit-and-resend's "< 1/2 >"); `head_run_id` the first message it hid. The
-- model context of the hidden branch is kept beside the conversation's transcript (sessions/<id>.rewind-<rewind id>.json) so switching
-- back restores it. `restored_at`: the branch was brought back (its runs are visible again).
CREATE TABLE native_rewinds (
 id uuid PRIMARY KEY,
 session_id uuid NOT NULL REFERENCES native_sessions(id),
 anchor_run_id uuid REFERENCES native_runs(id),
 head_run_id uuid NOT NULL REFERENCES native_runs(id),
 runs integer NOT NULL DEFAULT 0 CHECK(runs>=0),
 reason text NOT NULL DEFAULT 'rewind' CHECK(reason IN ('rewind','edit','switch')),
 created_at timestamptz NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
 restored_at text
);
CREATE INDEX native_rewinds_session ON native_rewinds(session_id,created_at);
-- What a file held before a main run's first write_file/edit_file of it (NULL hash: the file did not exist), and the hash it had after
-- the run's last such change. `skipped` rows name files that were changed but not kept (too big, not text, outside the workspace,
-- over the conversation's limit), so a rewind can say what it could not put back. Changes made by exec are never seen.
CREATE TABLE native_checkpoints (
 id uuid PRIMARY KEY,
 session_id uuid NOT NULL REFERENCES native_sessions(id),
 run_id uuid NOT NULL REFERENCES native_runs(id),
 path text NOT NULL CHECK(length(path) BETWEEN 1 AND 4096),
 state text NOT NULL CHECK(state IN ('tracked','skipped')),
 skip_reason text,
 before_hash text CHECK(before_hash IS NULL OR length(before_hash)=64),
 before_content text,
 after_hash text CHECK(after_hash IS NULL OR length(after_hash)=64),
 bytes integer NOT NULL DEFAULT 0 CHECK(bytes>=0),
 created_at timestamptz NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
 CHECK(state='skipped' OR before_hash IS NULL OR before_content IS NOT NULL)
);
CREATE UNIQUE INDEX native_checkpoints_run_path ON native_checkpoints(run_id,path);
CREATE INDEX native_checkpoints_session ON native_checkpoints(session_id,created_at);
