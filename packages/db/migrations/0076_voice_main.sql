-- aos:compat expand
ALTER TABLE native_sessions ADD COLUMN voice_owner_id text;
-- Not unique: the previous generation keeps running beside this one; ensureVoiceMain (native-agent.ts) inserts only when there is none.
CREATE INDEX native_sessions_voice_owner ON native_sessions(voice_owner_id) WHERE voice_owner_id IS NOT NULL;
