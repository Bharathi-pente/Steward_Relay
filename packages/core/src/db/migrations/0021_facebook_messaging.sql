-- Migration 0021 — Facebook Page Messenger and post comments.
--
-- Comments are a separate public surface from Messenger conversations; they
-- live in their own table and never reuse PSIDs. Subscription state is stored
-- per connected Page account so Channels → Facebook can display/repair it.

CREATE TABLE IF NOT EXISTS facebook_page_subscriptions (
  account_id         uuid PRIMARY KEY REFERENCES accounts(id) ON DELETE CASCADE,
  tenant_id          uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  page_id            text NOT NULL,
  subscribed_fields  text[] NOT NULL DEFAULT '{}',
  status             text NOT NULL DEFAULT 'unknown',
  last_error         text,
  last_checked_at    timestamptz,
  updated_at         timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS facebook_comments (
  id                   uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id            uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  account_id           uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  page_id              text NOT NULL,
  external_post_id     text NOT NULL,
  external_comment_id  text NOT NULL,
  parent_external_id   text,
  author_id            text,
  author_name          text,
  message              text,
  status               text NOT NULL DEFAULT 'visible',
  created_time         timestamptz,
  updated_time         timestamptz,
  last_event_at        timestamptz,
  created_at           timestamptz NOT NULL DEFAULT now(),
  updated_at           timestamptz NOT NULL DEFAULT now(),
  UNIQUE (account_id, external_comment_id)
);

CREATE INDEX IF NOT EXISTS ix_facebook_comments_list
  ON facebook_comments (tenant_id, account_id, created_time DESC);

CREATE INDEX IF NOT EXISTS ix_facebook_comments_post
  ON facebook_comments (account_id, external_post_id, created_time DESC);

CREATE TABLE IF NOT EXISTS facebook_webhook_quarantine (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  event_key   text NOT NULL UNIQUE,
  page_id     text,
  reason      text NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now()
);
