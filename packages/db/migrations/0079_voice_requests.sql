-- aos:compat expand
-- Spoken requests of a "메인" conversation that run in a work conversation of their own (docs/voice-calls.md): which request went where.
-- An older generation ignores it: the work conversations are ordinary console conversations.
CREATE TABLE native_voice_requests (
 main_session_id uuid NOT NULL REFERENCES native_sessions(id) ON DELETE CASCADE,
 request_key text NOT NULL CHECK(length(request_key) BETWEEN 1 AND 240),
 session_id uuid NOT NULL REFERENCES native_sessions(id) ON DELETE CASCADE,
 created_at text NOT NULL,
 PRIMARY KEY(main_session_id,request_key)
);
CREATE INDEX native_voice_requests_session ON native_voice_requests(session_id);
