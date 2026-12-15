-- Main agents (OpenClaw through standalone control) have no AgentOS run. A spawn delegation names exactly one creator:
-- either the caller Pi run (with its session) or a durable main actor identity such as main:external:<connection-uuid>.
-- delegations.caller_run_id/caller_session_id are declared nullable in 0001_foundation.sql (SQLite cannot drop NOT NULL in
-- place) and the three named table checks are attached to the added column (CHECK constraints are table-wide either way).
ALTER TABLE delegations ADD COLUMN created_by_actor text
  CONSTRAINT delegations_creator_exactly_one CHECK ((caller_run_id IS NULL) <> (created_by_actor IS NULL))
  CONSTRAINT delegations_caller_session_pair CHECK ((caller_run_id IS NULL) = (caller_session_id IS NULL))
  -- created_by_actor ~ '^main:[A-Za-z0-9:._-]{1,200}$'
  CONSTRAINT delegations_actor_identity CHECK (created_by_actor IS NULL OR (substr(created_by_actor,1,5) = 'main:' AND length(created_by_actor) BETWEEN 6 AND 205
    AND substr(created_by_actor,6) NOT GLOB '*[^A-Za-z0-9:._-]*' AND created_agent));
CREATE UNIQUE INDEX delegations_actor_target ON delegations(created_by_actor,target_run_id) WHERE created_by_actor IS NOT NULL;
CREATE INDEX delegations_created_agent_target ON delegations(target_run_id) WHERE created_agent;
