-- Migration 0019 — WhatsApp Business Cloud API live connector.
--
-- Additive only: existing account, conversation, message, webhook_event and
-- outbox tables remain the backbone. This adds WhatsApp metadata, durable send
-- jobs, status history, templates, media metadata, consent and quarantine.

CREATE TABLE IF NOT EXISTS whatsapp_accounts (
  account_id               uuid PRIMARY KEY REFERENCES accounts(id) ON DELETE CASCADE,
  tenant_id                uuid NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  app_id                   text NOT NULL,
  waba_id                  text NOT NULL,
  phone_number_id          text NOT NULL,
  display_phone            text,
  verified_name            text,
  business_portfolio_id    text,
  token_expires_at         timestamptz,
  credentials_verified_at  timestamptz,
  subscription_verified_at timestamptz,
  last_webhook_at          timestamptz,
  last_successful_send_at  timestamptz,
  last_error_code          text,
  last_error_at            timestamptz,
  created_at               timestamptz NOT NULL DEFAULT now(),
  updated_at               timestamptz NOT NULL DEFAULT now(),
  UNIQUE (app_id, phone_number_id)
);

CREATE INDEX IF NOT EXISTS ix_whatsapp_accounts_waba
  ON whatsapp_accounts (waba_id);
CREATE INDEX IF NOT EXISTS ix_whatsapp_accounts_phone
  ON whatsapp_accounts (phone_number_id);

ALTER TABLE conversations
  ADD COLUMN IF NOT EXISTS last_customer_message_at timestamptz;

ALTER TABLE messages
  ADD COLUMN IF NOT EXISTS message_type text,
  ADD COLUMN IF NOT EXISTS content jsonb,
  ADD COLUMN IF NOT EXISTS reply_to_provider_id text,
  ADD COLUMN IF NOT EXISTS provider_created_at timestamptz;

CREATE TABLE IF NOT EXISTS message_status_history (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id           uuid NOT NULL,
  account_id          uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  conversation_id     uuid,
  message_id          uuid REFERENCES messages(id) ON DELETE SET NULL,
  provider_message_id text NOT NULL,
  status              text NOT NULL,
  provider_timestamp  timestamptz,
  error               jsonb,
  event_key           text NOT NULL UNIQUE,
  created_at          timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS ix_message_status_history_message
  ON message_status_history (account_id, provider_message_id, created_at);

CREATE TABLE IF NOT EXISTS whatsapp_outbound_jobs (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id           uuid NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  account_id          uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  conversation_id     uuid NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  message_id          uuid NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
  client_request_id   text NOT NULL,
  payload             jsonb NOT NULL,
  payload_hash        text NOT NULL,
  state               text NOT NULL DEFAULT 'queued',
  attempts            integer NOT NULL DEFAULT 0,
  next_attempt_at     timestamptz,
  locked_at           timestamptz,
  provider_message_ref text,
  provider_response   jsonb,
  last_error_code     text,
  last_error          text,
  created_at          timestamptz NOT NULL DEFAULT now(),
  updated_at          timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, client_request_id)
);

CREATE INDEX IF NOT EXISTS ix_whatsapp_jobs_claim
  ON whatsapp_outbound_jobs (state, next_attempt_at, created_at);

CREATE TABLE IF NOT EXISTS whatsapp_templates (
  id                    uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id             uuid NOT NULL,
  account_id            uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  waba_id               text NOT NULL,
  provider_template_id  text,
  name                  text NOT NULL,
  language              text NOT NULL,
  category              text,
  status                text NOT NULL,
  components            jsonb NOT NULL DEFAULT '[]',
  synced_at             timestamptz NOT NULL DEFAULT now(),
  created_at            timestamptz NOT NULL DEFAULT now(),
  updated_at            timestamptz NOT NULL DEFAULT now(),
  UNIQUE (account_id, name, language)
);

CREATE TABLE IF NOT EXISTS whatsapp_media (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id         uuid NOT NULL,
  account_id        uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  message_id        uuid REFERENCES messages(id) ON DELETE SET NULL,
  direction         text NOT NULL,
  provider_media_id text NOT NULL,
  mime_type         text,
  bytes             bigint,
  storage_key       text,
  scan_state        text NOT NULL DEFAULT 'pending',
  expires_at        timestamptz,
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now(),
  UNIQUE (account_id, provider_media_id)
);

CREATE TABLE IF NOT EXISTS whatsapp_consent (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id   uuid NOT NULL,
  account_id  uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  contact     text NOT NULL,
  status      text NOT NULL,
  source      text,
  revoked_at  timestamptz,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now(),
  UNIQUE (account_id, contact)
);

CREATE TABLE IF NOT EXISTS whatsapp_webhook_quarantine (
  event_key       text PRIMARY KEY,
  app_id          text,
  waba_id         text,
  phone_number_id text,
  reason          text NOT NULL,
  received_at     timestamptz NOT NULL DEFAULT now()
);
