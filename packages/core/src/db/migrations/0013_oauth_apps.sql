-- Migration 0013 — tenant-owned OAuth applications.
--
-- LinkedIn's client id/secret belong to the developer application, but the
-- operator should not have to edit .env and restart to use it. Storing them per
-- tenant means the Channels UI can collect them, and the secret stays encrypted
-- in the vault like every other credential.
--
-- The environment variables remain as a fallback for deployments that prefer
-- configuration over UI.

CREATE TABLE IF NOT EXISTS oauth_apps (
  id                      uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id               uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  platform                text NOT NULL,
  client_id               text NOT NULL,
  -- AES-256-GCM envelope bound to `oauth:<tenant>:<platform>`.
  client_secret_envelope  jsonb NOT NULL,
  redirect_uri            text NOT NULL,
  scopes                  text,
  created_at              timestamptz NOT NULL DEFAULT now(),
  updated_at              timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, platform)
);
