-- aos:compat expand
-- Task graphs of a conversation (apps/control/src/native-task-graph.ts, docs/task-graphs.md). New tables only: an older Control never
-- reads them and keeps working while both generations share the database (a graph simply does not move on there).
-- A graph is a set of dependent sub-agent tasks the main agent handed over once. `run_id`: the main run it works for (the parent of the
-- sub-agents it starts); `requester`: whose authority they get, `steered`: who else must still be allowed (kept over a retry), `model`: that run's model choice, `tainted`/`read_secret`: what that run
-- had read when it wrote the tasks. `round` rises with every retry, so each round reports once (`notified_at`).
CREATE TABLE native_task_graphs (
 id uuid PRIMARY KEY,
 session_id uuid NOT NULL REFERENCES native_sessions(id) ON DELETE CASCADE,
 run_id uuid NOT NULL,
 title text NOT NULL CHECK(length(title) BETWEEN 1 AND 200),
 concurrency integer NOT NULL CHECK(concurrency>=1),
 state text NOT NULL DEFAULT 'running' CHECK(state IN ('running','succeeded','failed','cancelled')),
 round integer NOT NULL DEFAULT 1 CHECK(round>=1),
 requester jsonb NOT NULL,
 steered jsonb NOT NULL DEFAULT '[]',
 model jsonb,
 tainted integer NOT NULL DEFAULT 0 CHECK(tainted IN (0,1)),
 read_secret integer NOT NULL DEFAULT 0 CHECK(read_secret IN (0,1)),
 stuck_at text,
 stuck_reason text CHECK(stuck_reason IS NULL OR length(stuck_reason)<=1000),
 notified_at text,
 created_at timestamptz NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
 updated_at timestamptz NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
 finished_at text
);
CREATE INDEX native_task_graphs_session ON native_task_graphs(session_id,created_at);
CREATE INDEX native_task_graphs_open ON native_task_graphs(state,notified_at);
-- One task. A start is claimed by moving it from pending to running together with the id its run will have (`run_id`) and the process
-- that starts it (`owner`), in one transaction: no second process can start it, and a claim whose run never appeared is found.
CREATE TABLE native_task_graph_nodes (
 graph_id uuid NOT NULL REFERENCES native_task_graphs(id) ON DELETE CASCADE,
 node_id text NOT NULL CHECK(length(node_id) BETWEEN 1 AND 128),
 position integer NOT NULL CHECK(position>=0),
 title text NOT NULL CHECK(length(title) BETWEEN 1 AND 200),
 task text NOT NULL CHECK(length(task) BETWEEN 1 AND 12000),
 role text NOT NULL CHECK(role IN ('coding','task')),
 depends_on jsonb NOT NULL,
 options jsonb NOT NULL,
 state text NOT NULL DEFAULT 'pending' CHECK(state IN ('pending','running','succeeded','failed','blocked','cancelled')),
 attempt integer NOT NULL DEFAULT 0 CHECK(attempt>=0),
 run_id uuid,
 session_id uuid,
 owner text CHECK(owner IS NULL OR length(owner)<=100),
 result text CHECK(result IS NULL OR length(result)<=8000),
 error text CHECK(error IS NULL OR length(error)<=1000),
 wait_reason text CHECK(wait_reason IS NULL OR length(wait_reason)<=1000),
 started_at text,
 finished_at text,
 PRIMARY KEY(graph_id,node_id)
);
CREATE UNIQUE INDEX native_task_graph_nodes_run ON native_task_graph_nodes(run_id) WHERE run_id IS NOT NULL;
