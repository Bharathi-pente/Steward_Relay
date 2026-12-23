-- Migration 0024 — Instagram Unified Login (Facebook Login for Business).
--
-- Adds per-app configuration ID / login mode for Instagram apps and stores
-- per-account webhook subscription state. Other OAuth channels leave both
-- columns null.

ALTER TABLE oauth_apps
  ADD COLUMN IF NOT EXISTS config_id text;

ALTER TABLE oauth_apps
  ADD COLUMN IF NOT EXISTS login_mode text;

CREATE TABLE IF NOT EXISTS instagram_webhook_subscriptions (
  account_id         uuid PRIMARY KEY REFERENCES accounts(id) ON DELETE CASCADE,
  tenant_id          uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  ig_user_id         text NOT NULL,
  subscribed_fields  text[] NOT NULL DEFAULT '{}',
  status             text NOT NULL DEFAULT 'unknown',
  last_error         text,
  last_checked_at    timestamptz,
  updated_at         timestamptz NOT NULL DEFAULT now()
);
