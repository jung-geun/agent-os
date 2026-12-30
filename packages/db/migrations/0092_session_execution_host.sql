-- aos:compat expand
-- An explicit execution location is immutable and survives a missing SSH registry.
ALTER TABLE native_sessions ADD COLUMN execution_host text;
ALTER TABLE native_sessions ADD COLUMN execution_host_fingerprint text;
