-- aos:compat expand
-- Google Chat sends an interaction event again when its answer was lost. One row per message keeps a repeat, also one after a
-- Control restart, from being handled twice (google-chat-inbox.ts). Only resource names are kept, never what was written.
CREATE TABLE google_chat_inbox (
 message_name TEXT PRIMARY KEY,
 received_at INTEGER NOT NULL,
 claim TEXT,
 lease_until INTEGER NOT NULL,
 done_at INTEGER
);
CREATE INDEX google_chat_inbox_received ON google_chat_inbox(received_at);
