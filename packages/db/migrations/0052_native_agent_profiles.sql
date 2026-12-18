-- aos:compat expand
-- Custom sub-agent definitions (agent-definitions.ts, docs/subagents.md): what a spawn_agent child got from the definition it was
-- started with (name, source file and hash, tool limit, instructions), kept with its sub-session so a resumed or restarted child keeps
-- the same limit even when the file changed since. A nullable column only (zero-downtime safe): an older Control never reads it, so a
-- child it resumes during an update runs with its role's tools (no narrower limit) until the update finishes.
ALTER TABLE native_sessions ADD COLUMN agent_profile text CHECK(agent_profile IS NULL OR length(agent_profile) BETWEEN 2 AND 100000);
