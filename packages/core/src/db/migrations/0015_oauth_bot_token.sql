-- Migration 0015 — per-tenant operator bot token.
--
-- Discord needs an operator-owned bot token. Storing it with the tenant's OAuth
-- application lets the operator change it in Channels → Discord instead of
-- editing .env and restarting. The value is sealed like the client secret.

ALTER TABLE oauth_apps ADD COLUMN IF NOT EXISTS bot_token_envelope jsonb;
