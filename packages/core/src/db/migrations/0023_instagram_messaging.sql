-- Migration 0023 — Instagram comments and webhook quarantine.
--
-- Instagram comment events are public post comments, kept separate from
-- Messenger/DM conversations and from Facebook Page comments.

CREATE TABLE IF NOT EXISTS instagram_comments (
  id                   uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id            uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  account_id           uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  ig_user_id           text NOT NULL,
  external_media_id    text NOT NULL,
  external_comment_id  text NOT NULL,
  parent_external_id   text,
  author_id            text,
  author_username      text,
  message              text,
  permalink_url        text,
  status               text NOT NULL DEFAULT 'visible',
  created_time         timestamptz,
  updated_time         timestamptz,
  last_event_at        timestamptz,
  created_at           timestamptz NOT NULL DEFAULT now(),
  updated_at           timestamptz NOT NULL DEFAULT now(),
  UNIQUE (account_id, external_comment_id)
);

CREATE INDEX IF NOT EXISTS ix_instagram_comments_list
  ON instagram_comments (tenant_id, account_id, created_time DESC);

CREATE INDEX IF NOT EXISTS ix_instagram_comments_media
  ON instagram_comments (account_id, external_media_id, created_time DESC);

CREATE TABLE IF NOT EXISTS instagram_webhook_quarantine (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  event_key    text NOT NULL UNIQUE,
  account_ref  text,
  reason       text NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT now()
);
