-- Migration 0012 — LinkedIn connector.
--
-- Additive only: every column is nullable, so existing posts, attempts and
-- adapters behave exactly as before.

-- LinkedIn posts are either PUBLIC or CONNECTIONS-only. Null means "use the
-- channel default", which keeps existing rows and other channels untouched.
ALTER TABLE posts ADD COLUMN IF NOT EXISTS visibility text;

-- OAuth state must be single-use. `connection_attempts.state` tracks the flow
-- stage; `consumed_at` records that a callback already exchanged this state.
ALTER TABLE connection_attempts ADD COLUMN IF NOT EXISTS consumed_at timestamptz;

-- The callback looks an attempt up by the hash of the state.
CREATE INDEX IF NOT EXISTS ix_attempts_state_token
  ON connection_attempts (state_token)
  WHERE state_token IS NOT NULL;
