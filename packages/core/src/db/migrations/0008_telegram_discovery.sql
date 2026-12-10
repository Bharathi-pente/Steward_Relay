-- Migration 0008 — on-screen chat discovery.
--
-- Users should not have to run a CLI to learn a chat id. The UI shows a short
-- code; the user sends it to the bot; we poll getUpdates, match the code, and
-- record the chat automatically.
--
-- `update_offset` is the getUpdates cursor. Without it every poll replays the
-- same updates, so we could never tell a new message from an old one and the
-- code would appear to match repeatedly.

ALTER TABLE telegram_connections ADD COLUMN IF NOT EXISTS discovery_code text;
ALTER TABLE telegram_connections ADD COLUMN IF NOT EXISTS discovery_expires_at timestamptz;
ALTER TABLE telegram_connections ADD COLUMN IF NOT EXISTS update_offset bigint;
