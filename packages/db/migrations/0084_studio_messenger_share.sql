-- aos:compat expand
-- A non-null title identifies a fixed messenger share and keeps later title edits private.
ALTER TABLE studio_shares ADD COLUMN delivery_title text;
