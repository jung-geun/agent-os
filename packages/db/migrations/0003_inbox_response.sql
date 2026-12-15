ALTER TABLE channel_inbox ADD COLUMN response jsonb;
DROP TRIGGER channel_inbox_identity;
-- aos_identity_guard('state','ignore_reason','run_id','processed_at','response')
CREATE TRIGGER channel_inbox_identity BEFORE UPDATE ON channel_inbox BEGIN
  SELECT RAISE(ABORT,'23514: channel_inbox operation identity is immutable')
  WHERE (NEW.id,NEW.provider,NEW.external_event_id,NEW.external_event_kind,NEW.conversation_key,NEW.sender_id,NEW.command,NEW.raw_payload,NEW.reply_target,NEW.received_at)
    IS NOT (OLD.id,OLD.provider,OLD.external_event_id,OLD.external_event_kind,OLD.conversation_key,OLD.sender_id,OLD.command,OLD.raw_payload,OLD.reply_target,OLD.received_at);
END;
