-- Migration 0011 — iMessage channel (LoopMessage).
--
-- Deliberately separate from the Telegram tables: a bot has a token, a webhook
-- it registers itself and chats keyed by numeric id; an iMessage connection has
-- an organisation API key, a webhook secret the operator also pastes into the
-- provider dashboard, and contacts keyed by email or phone. Sharing a table
-- would mean a column that is null for half the rows.
--
-- Nothing here touches existing data.

CREATE TABLE IF NOT EXISTS imessage_connections (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id           uuid NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  display_name        text,
  -- AES-256-GCM envelope bound to this row via AAD `imessage:<tenant>:<id>`.
  api_key_envelope    jsonb,
  -- sha256 of the value the operator also configures in LoopMessage.
  webhook_secret_hash text,
  status              text NOT NULL DEFAULT 'CONNECTED'
                        CHECK (status IN ('CONNECTED', 'INVALID', 'DISCONNECTED')),
  webhook_status      text NOT NULL DEFAULT 'NOT_CONFIGURED'
                        CHECK (webhook_status IN ('NOT_CONFIGURED', 'ACTIVE', 'ERROR')),
  last_validated_at   timestamptz,
  last_error          text,
  created_at          timestamptz NOT NULL DEFAULT now(),
  updated_at          timestamptz NOT NULL DEFAULT now(),
  UNIQUE (id, tenant_id),
  -- A disconnected connection must not keep a usable credential.
  CHECK ((status = 'DISCONNECTED' AND api_key_envelope IS NULL)
      OR (status <> 'DISCONNECTED' AND api_key_envelope IS NOT NULL))
);

CREATE INDEX IF NOT EXISTS ix_imsg_connections_tenant
  ON imessage_connections (tenant_id, status);

CREATE TABLE IF NOT EXISTS imessage_contacts (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  connection_id uuid NOT NULL,
  tenant_id     uuid NOT NULL,
  -- Email or E.164 phone, exactly as LoopMessage reports it.
  contact       text NOT NULL,
  display_name  text,
  -- Discovered contacts start paused; receiving never authorises sending.
  enabled       boolean NOT NULL DEFAULT false,
  last_seen_at  timestamptz NOT NULL DEFAULT now(),
  created_at    timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (connection_id, tenant_id)
    REFERENCES imessage_connections(id, tenant_id) ON DELETE CASCADE,
  UNIQUE (connection_id, contact),
  UNIQUE (id, connection_id, tenant_id)
);

CREATE INDEX IF NOT EXISTS ix_imsg_contacts_tenant
  ON imessage_contacts (tenant_id, connection_id);

CREATE TABLE IF NOT EXISTS imessage_events (
  connection_id uuid NOT NULL,
  tenant_id     uuid NOT NULL,
  -- LoopMessage's webhook id: the dedupe key across provider retries.
  webhook_id    text NOT NULL,
  event_type    text NOT NULL,
  payload       jsonb NOT NULL,
  received_at   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (connection_id, webhook_id),
  FOREIGN KEY (connection_id, tenant_id)
    REFERENCES imessage_connections(id, tenant_id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS ix_imsg_events_received
  ON imessage_events (received_at DESC);
