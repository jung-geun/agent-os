-- aos:compat expand
-- A selected source is a reference by id, not a credential. Old projects still infer their source from origin.
ALTER TABLE projects ADD COLUMN git_source_id text;
