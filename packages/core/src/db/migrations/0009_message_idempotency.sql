-- Migration 0009 — inbound Telegram messages reach the inbox.
--
-- The inbox lists conversations joined to accounts and orders messages within
-- a thread. Telegram's `update_id` is unique per bot but not per thread, so the
-- natural idempotency key for a message is the pair (conversation, platform
-- message reference). Without this index a redelivered update cannot be
-- distinguished from a new one.

CREATE UNIQUE INDEX IF NOT EXISTS ux_messages_conversation_platform_ref
  ON messages (conversation_id, platform_message_ref);
