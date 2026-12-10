-- Migration 0005 — sessions.
--
-- A cookie never holds the API token itself. It holds an opaque session id,
-- and the session maps to an api_key. Revoking the key therefore kills every
-- session it minted, which a raw-token cookie could not do.

CREATE TABLE IF NOT EXISTS sessions (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  api_key_id  uuid NOT NULL REFERENCES api_keys(id) ON DELETE CASCADE,
  tenant_id   uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  user_agent  text,
  created_at  timestamptz NOT NULL DEFAULT now(),
  expires_at  timestamptz NOT NULL DEFAULT now() + interval '7 days'
);

CREATE INDEX IF NOT EXISTS ix_sessions_key ON sessions (api_key_id);
CREATE INDEX IF NOT EXISTS ix_sessions_expiry ON sessions (expires_at);
