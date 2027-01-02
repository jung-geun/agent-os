-- aos:compat expand
-- A permission mode newer than the four permission_mode may hold (its CHECK, migration 0039): now `dontAsk` (허용된 도구만,
-- packages/contracts/src/permission-mode.ts). permission_mode then holds the closest mode that allows no more (`plan`: reading only), so
-- an older Control, which never reads this column, refuses what the new mode refuses and more. The choice counts only beside that
-- mode: when an older Control switches the conversation to another one, what it wrote wins. No list of names here on purpose: a later
-- mode then needs no column of its own, and a name a Control does not know is read as the mode beside it.
ALTER TABLE native_sessions ADD COLUMN permission_choice text CHECK(permission_choice IS NULL OR length(permission_choice) BETWEEN 1 AND 40);
