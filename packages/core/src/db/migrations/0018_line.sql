-- Migration 0018 — LINE Messaging API.
--
-- LINE shares the generic accounts/credentials, webhook_events, conversations
-- and messages tables. This column records the last signed LINE webhook
-- (including the console's empty-event Verify request) for the channel card.

ALTER TABLE accounts ADD COLUMN IF NOT EXISTS webhook_verified_at timestamptz;
