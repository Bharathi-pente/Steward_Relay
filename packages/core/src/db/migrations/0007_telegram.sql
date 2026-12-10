-- Migration 0007 — Telegram connector.
--
-- Follows the implementation guide's model, adapted from `workspace_id` to our
-- `tenant_id`. Deliberately separate from the generic `accounts` table: a
-- Telegram bot has its own lifecycle (token validation, bot-wide webhook,
-- destination discovery) that does not generalise.

CREATE TABLE IF NOT EXISTS telegram_connections (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id           uuid NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  -- Globally unique: a bot can only carry one webhook, so it belongs to one
  -- connection. Reserving the id on disconnect stops silent takeovers.
  bot_id              text NOT NULL UNIQUE,
  bot_username        text NOT NULL,
  bot_name            text NOT NULL,
  display_name        text,
  -- AES-256-GCM envelope, bound to this connection via AAD.
  token_envelope      jsonb,
  status              text NOT NULL DEFAULT 'CONNECTED'
                        CHECK (status IN ('CONNECTED', 'INVALID', 'DISCONNECTED')),
  webhook_status      text NOT NULL DEFAULT 'NOT_CONFIGURED'
                        CHECK (webhook_status IN ('NOT_CONFIGURED', 'EXTERNAL', 'PENDING', 'ACTIVE', 'ERROR')),
  webhook_secret_hash text,
  last_validated_at   timestamptz,
  last_error          text,
  created_at          timestamptz NOT NULL DEFAULT now(),
  updated_at          timestamptz NOT NULL DEFAULT now(),
  UNIQUE (id, tenant_id),
  -- A disconnected connection must not keep a usable credential.
  CHECK ((status = 'DISCONNECTED' AND token_envelope IS NULL)
      OR (status <> 'DISCONNECTED' AND token_envelope IS NOT NULL))
);

CREATE INDEX IF NOT EXISTS ix_tg_connections_tenant
  ON telegram_connections (tenant_id, status);

CREATE TABLE IF NOT EXISTS telegram_destinations (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  connection_id uuid NOT NULL,
  tenant_id     uuid NOT NULL,
  chat_id       text NOT NULL,
  chat_type     text NOT NULL
                  CHECK (chat_type IN ('private', 'group', 'supergroup', 'channel')),
  title         text,
  -- Discovered destinations default to disabled; enabling is an explicit act.
  enabled       boolean NOT NULL DEFAULT false,
  last_seen_at  timestamptz NOT NULL DEFAULT now(),
  created_at    timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (connection_id, tenant_id)
    REFERENCES telegram_connections(id, tenant_id) ON DELETE CASCADE,
  UNIQUE (connection_id, chat_id),
  UNIQUE (id, connection_id, tenant_id)
);

CREATE TABLE IF NOT EXISTS telegram_updates (
  connection_id     uuid NOT NULL,
  tenant_id         uuid NOT NULL,
  update_id         bigint NOT NULL,
  event_type        text NOT NULL,
  -- Minimal metadata only: chat id/type/title. Never full message text.
  payload           jsonb NOT NULL,
  processing_status text NOT NULL DEFAULT 'PENDING'
                      CHECK (processing_status IN ('PENDING', 'PROCESSED', 'FAILED')),
  received_at       timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (connection_id, update_id),
  FOREIGN KEY (connection_id, tenant_id)
    REFERENCES telegram_connections(id, tenant_id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS ix_tg_updates_pending
  ON telegram_updates (processing_status, received_at);

CREATE TABLE IF NOT EXISTS telegram_message_attempts (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id           uuid NOT NULL,
  connection_id       uuid NOT NULL,
  destination_id      uuid NOT NULL,
  idempotency_key     text NOT NULL,
  request_hash        text NOT NULL,
  status              text NOT NULL DEFAULT 'PENDING'
                        CHECK (status IN ('PENDING', 'SENT', 'FAILED', 'UNKNOWN')),
  provider_message_id text,
  error_code          text,
  created_at          timestamptz NOT NULL DEFAULT now(),
  updated_at          timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (destination_id, connection_id, tenant_id)
    REFERENCES telegram_destinations(id, connection_id, tenant_id) ON DELETE RESTRICT,
  UNIQUE (tenant_id, idempotency_key)
);
