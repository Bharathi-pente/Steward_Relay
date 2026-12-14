-- Migration 0016 — durable Bluesky DM sync state.
--
-- The chat log cursor is opaque. It must survive worker restarts and only move
-- after the events it covers are durably ingested. `bootstrapped` records that
-- the first baseline completed, so pre-connection history does not notify.

CREATE TABLE IF NOT EXISTS bluesky_inbox_state (
  account_id      uuid PRIMARY KEY REFERENCES accounts(id) ON DELETE CASCADE,
  tenant_id       uuid NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  cursor          text,
  bootstrapped    boolean NOT NULL DEFAULT false,
  last_success_at timestamptz,
  failure_count   integer NOT NULL DEFAULT 0,
  last_error      text,
  updated_at      timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS ix_bluesky_inbox_tenant
  ON bluesky_inbox_state (tenant_id);
