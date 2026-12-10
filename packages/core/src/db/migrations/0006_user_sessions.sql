-- Migration 0006 — sessions belong to a USER, not to an API key.
--
-- The previous shape was inverted: it made a developer token the way you log
-- in, which is a chicken-and-egg. Tokens are minted from inside a signed-in
-- account; the session therefore hangs off the user.
--
-- Dev-only table, so a replace is honest here rather than a staged migration.

DROP TABLE IF EXISTS sessions;

CREATE TABLE sessions (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id    uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  tenant_id  uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  user_agent text,
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL DEFAULT now() + interval '7 days'
);

CREATE INDEX IF NOT EXISTS ix_sessions_user ON sessions (user_id);
CREATE INDEX IF NOT EXISTS ix_sessions_expiry ON sessions (expires_at);

-- Memberships are how a user reaches a tenant. One row per user per tenant.
CREATE INDEX IF NOT EXISTS ix_memberships_user ON memberships (user_id);
