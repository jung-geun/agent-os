-- aos:compat expand
-- Explicit, item-scoped authorization captured at authenticated ingress, never from model input.
ALTER TABLE native_runs ADD COLUMN todo_remove_id text;
