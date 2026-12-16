-- Migration 0020 — Mastodon dynamic OAuth app registrations.
--
-- Mastodon apps are registered per instance and per callback/scope
-- configuration. Secrets use the existing AES-GCM vault with AAD bound to the
-- tenant and instance origin.

CREATE TABLE IF NOT EXISTS mastodon_apps (
  id                     uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id              uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  instance_origin        text NOT NULL,
  redirect_uri           text NOT NULL,
  scopes                 text NOT NULL,
  client_id              text NOT NULL,
  client_secret_envelope jsonb NOT NULL,
  created_at             timestamptz NOT NULL DEFAULT now(),
  updated_at             timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, instance_origin, redirect_uri, scopes)
);

CREATE INDEX IF NOT EXISTS ix_mastodon_apps_tenant
  ON mastodon_apps (tenant_id, instance_origin);
