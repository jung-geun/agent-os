-- aos:compat expand
-- Project TODOs (packages/contracts/src/project-todos.ts, apps/control/src/project-todos.ts): a board every conversation of a project
-- shares (its orchestrator and their sub-agents), apart from a run's own todo list (todo_write, the "session TODO"). One agent proposes
-- an item, another claims and finishes it, the owner reads, adds, closes or reassigns them in the web. Only new tables: an older Control
-- never reads them and keeps working while both generations share the database.
-- number: the item's number within its project (#12), the handle agents use. proposed_by / assignee: who
-- ({kind:orchestrator|agent|owner, sessionId, runId, label}); assignee_session: the assignee's conversation (claims and "mine").
CREATE TABLE project_todos (
 id uuid PRIMARY KEY,
 project_id uuid NOT NULL REFERENCES projects(id),
 number integer NOT NULL CHECK(number>=1),
 title text NOT NULL CHECK(length(title) BETWEEN 1 AND 200),
 detail text NOT NULL DEFAULT '' CHECK(length(detail)<=4000),
 state text NOT NULL DEFAULT 'open' CHECK(state IN ('open','claimed','in_progress','blocked','done','cancelled')),
 priority text NOT NULL DEFAULT 'normal' CHECK(priority IN ('low','normal','high')),
 proposed_by jsonb NOT NULL,
 assignee jsonb,
 assignee_session uuid,
 result text CHECK(result IS NULL OR length(result)<=4000),
 created_at timestamptz NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
 updated_at timestamptz NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
 claimed_at timestamptz,
 closed_at timestamptz,
 UNIQUE(project_id,number)
);
CREATE INDEX project_todos_project ON project_todos(project_id,state,updated_at);
CREATE INDEX project_todos_assignee ON project_todos(assignee_session) WHERE assignee_session IS NOT NULL;
-- What happened to each item (added, claimed, state changes, results, comments, reassignment), oldest first.
CREATE TABLE project_todo_events (
 id uuid PRIMARY KEY,
 todo_id uuid NOT NULL REFERENCES project_todos(id),
 project_id uuid NOT NULL REFERENCES projects(id),
 actor jsonb NOT NULL,
 action text NOT NULL CHECK(action IN ('added','claimed','released','assigned','updated','state','done','cancelled','reopened','comment')),
 from_state text,
 to_state text,
 note text CHECK(note IS NULL OR length(note)<=4000),
 created_at timestamptz NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX project_todo_events_todo ON project_todo_events(todo_id,created_at);
