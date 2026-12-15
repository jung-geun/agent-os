-- Existing email owners, credential hashes and sessions are deliberately untouched.
-- auth_user.email is declared nullable in 0001_foundation.sql (SQLite cannot drop NOT NULL in place).
-- SQLite cannot add a UNIQUE column or a table CHECK: the unique key becomes the equivalent unique index and the two named
-- checks are attached to the added columns (CHECK constraints are table-wide either way).
ALTER TABLE auth_user ADD COLUMN username text
  CONSTRAINT auth_user_username_format CHECK (username IS NULL OR (username = lower(username) AND length(username) BETWEEN 3 AND 30 AND username NOT GLOB '*[^a-z0-9_.]*'));
ALTER TABLE auth_user ADD COLUMN display_username text
  CONSTRAINT auth_user_login_identity CHECK (email IS NOT NULL OR username IS NOT NULL);
CREATE UNIQUE INDEX auth_user_username_key ON auth_user(username);
