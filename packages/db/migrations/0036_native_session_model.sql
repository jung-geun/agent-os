-- A main session may use its own model instead of the agent's default. Both columns are set together or both are NULL
-- (follow the default); Control enforces the pair. Sub-sessions leave them NULL and run on their parent run's model.
ALTER TABLE native_sessions ADD COLUMN connection_id uuid;
ALTER TABLE native_sessions ADD COLUMN model text CHECK(model IS NULL OR length(model) BETWEEN 1 AND 256);
