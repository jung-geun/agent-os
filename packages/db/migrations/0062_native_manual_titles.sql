-- aos:compat expand
-- Manual names are durable even before a conversation has any run or title event.
ALTER TABLE native_sessions ADD COLUMN title_manual integer NOT NULL DEFAULT 0 CHECK(title_manual IN (0,1));
