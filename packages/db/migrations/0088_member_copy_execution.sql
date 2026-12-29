-- aos:compat expand
ALTER TABLE collaboration_members ADD COLUMN copy_daily_token_cap integer NOT NULL DEFAULT 0 CHECK(copy_daily_token_cap BETWEEN 0 AND 10000000);
ALTER TABLE collaboration_members ADD COLUMN copy_run_revision integer NOT NULL DEFAULT 0;
-- Keep the original snapshot immutable, including for copy deduplication.
ALTER TABLE collaboration_copies ADD COLUMN continued_messages jsonb NOT NULL DEFAULT '[]';

CREATE TABLE collaboration_copy_usage (
  member_id text NOT NULL REFERENCES collaboration_members(user_id) ON DELETE CASCADE,
  utc_day text NOT NULL,
  tokens integer NOT NULL CHECK(tokens >= 0),
  active_run text,
  active_until integer,
  PRIMARY KEY(member_id,utc_day)
);
