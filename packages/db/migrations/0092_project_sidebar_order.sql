-- aos:compat expand
-- Owner's sidebar order; NULL retains the previous alphabetical order for existing projects.
ALTER TABLE projects ADD COLUMN sidebar_order integer;
