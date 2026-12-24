-- aos:compat expand
-- The previous generation neither reads nor writes these tables.
CREATE TABLE native_agent_boards (
 id uuid PRIMARY KEY,
 session_id uuid NOT NULL REFERENCES native_sessions(id) ON DELETE CASCADE,
 graph_id uuid REFERENCES native_task_graphs(id) ON DELETE CASCADE,
 parent_run_id uuid NOT NULL,
 independent integer NOT NULL DEFAULT 0 CHECK(independent IN (0,1)),
 stopped integer NOT NULL DEFAULT 0 CHECK(stopped IN (0,1)),
 created_ms integer NOT NULL,
 last_seq integer NOT NULL DEFAULT 0,
 wake_count integer NOT NULL DEFAULT 0,
 last_activity_ms integer NOT NULL DEFAULT 0,
 check_count integer NOT NULL DEFAULT 0,
 confirmed_count integer NOT NULL DEFAULT 0,
 refuted_count integer NOT NULL DEFAULT 0,
 not_checked_count integer NOT NULL DEFAULT 0
);
CREATE INDEX native_agent_boards_session ON native_agent_boards(session_id,created_ms);
CREATE TABLE native_agent_board_workers (
 session_id uuid PRIMARY KEY REFERENCES native_sessions(id) ON DELETE CASCADE,
 board_id uuid NOT NULL REFERENCES native_agent_boards(id) ON DELETE CASCADE,
 initial_run_id uuid NOT NULL,
 parent_run_id uuid NOT NULL,
 read_secret integer NOT NULL DEFAULT 0 CHECK(read_secret IN (0,1))
);
CREATE INDEX native_agent_board_workers_board ON native_agent_board_workers(board_id);
CREATE TABLE native_agent_board_messages (
 board_id uuid NOT NULL REFERENCES native_agent_boards(id) ON DELETE CASCADE,
 seq integer NOT NULL,
 sender uuid NOT NULL,
 role text NOT NULL CHECK(role IN ('owner','manager')),
 authority jsonb NOT NULL CHECK(length(authority)<=8192),
 tainted integer NOT NULL CHECK(tainted IN (0,1)),
 read_secret integer NOT NULL CHECK(read_secret IN (0,1)),
 dedupe text NOT NULL CHECK(length(dedupe)=64),
 payload jsonb NOT NULL CHECK(length(payload)<=4600),
 at_ms integer NOT NULL,
 PRIMARY KEY(board_id,seq),
 UNIQUE(board_id,sender,dedupe)
);
CREATE INDEX native_agent_board_messages_expiry ON native_agent_board_messages(at_ms);
CREATE TABLE native_agent_board_conclusions (
 board_id uuid NOT NULL REFERENCES native_agent_boards(id) ON DELETE CASCADE,
 sender uuid NOT NULL,
 PRIMARY KEY(board_id,sender)
);
CREATE TABLE native_agent_board_verifications (
 board_id uuid NOT NULL REFERENCES native_agent_boards(id) ON DELETE CASCADE,
 request_seq integer NOT NULL,
 worker uuid NOT NULL,
 worker_run uuid NOT NULL,
 verifier uuid NOT NULL CHECK(worker<>verifier),
 outcome text CHECK(outcome IN ('confirmed','refuted','not_checked')),
 answer_seq integer,
 PRIMARY KEY(board_id,request_seq),
 UNIQUE(board_id,worker_run)
);
CREATE TABLE native_agent_board_mentions (
 board_id uuid NOT NULL,
 seq integer NOT NULL,
 recipient uuid NOT NULL REFERENCES native_sessions(id) ON DELETE CASCADE,
 sender uuid NOT NULL,
 state text NOT NULL DEFAULT 'pending' CHECK(state IN ('pending','delivered','woken','suppressed')),
 claimed_ms integer,
 PRIMARY KEY(board_id,seq,recipient),
 FOREIGN KEY(board_id,seq) REFERENCES native_agent_board_messages(board_id,seq) ON DELETE CASCADE
);
CREATE INDEX native_agent_board_mentions_pending ON native_agent_board_mentions(state,recipient);
CREATE INDEX native_agent_board_mentions_pair ON native_agent_board_mentions(board_id,sender,recipient,claimed_ms);
CREATE TABLE native_agent_board_wake_log (
 board_id uuid NOT NULL REFERENCES native_agent_boards(id) ON DELETE CASCADE,
 seq integer NOT NULL,
 recipient uuid NOT NULL REFERENCES native_sessions(id) ON DELETE CASCADE,
 sender uuid NOT NULL,
 woke integer NOT NULL CHECK(woke IN (0,1)),
 at_ms integer NOT NULL,
 PRIMARY KEY(board_id,seq,recipient)
);
CREATE INDEX native_agent_board_wake_log_recipient ON native_agent_board_wake_log(recipient,at_ms);
CREATE INDEX native_agent_board_wake_log_sender ON native_agent_board_wake_log(sender,at_ms);
CREATE INDEX native_agent_board_wake_log_time ON native_agent_board_wake_log(at_ms);
CREATE TABLE native_agent_board_run_trust (
 session_id uuid NOT NULL REFERENCES native_sessions(id) ON DELETE CASCADE,
 role text NOT NULL CHECK(role IN ('owner','manager')),
 read_secret integer NOT NULL CHECK(read_secret IN (0,1)),
 PRIMARY KEY(session_id)
);
CREATE TABLE native_agent_board_waits (
 session_id uuid PRIMARY KEY REFERENCES native_sessions(id) ON DELETE CASCADE,
 run_id uuid NOT NULL
);
CREATE INDEX native_agent_board_verifications_run ON native_agent_board_verifications(worker_run);
