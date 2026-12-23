-- Migration 0026 — Threads connector state and public replies.
--
-- threads_publish_state keeps container/post progress so a worker retry can
-- resume or reconcile instead of creating duplicate Threads posts. Threads
-- public replies are stored separately from Facebook/Instagram comments and
-- from Messenger conversations.

CREATE TABLE IF NOT EXISTS threads_publish_state (
  post_id            uuid NOT NULL REFERENCES posts(id) ON DELETE CASCADE,
  account_id         uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  stage              text NOT NULL DEFAULT 'created',
  container_id       text,
  child_ids          jsonb NOT NULL DEFAULT '[]'::jsonb,
  provider_post_id   text,
  permalink          text,
  last_error         text,
  updated_at         timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (post_id, account_id)
);

CREATE TABLE IF NOT EXISTS threads_replies (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id          uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  account_id         uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  root_post_id       text NOT NULL,
  parent_reply_id    text,
  provider_reply_id  text NOT NULL,
  author_id          text,
  author_username    text,
  text               text,
  permalink          text,
  created_time       timestamptz,
  direction          text NOT NULL DEFAULT 'inbound',
  created_at         timestamptz NOT NULL DEFAULT now(),
  updated_at         timestamptz NOT NULL DEFAULT now(),
  UNIQUE (account_id, provider_reply_id)
);

CREATE INDEX IF NOT EXISTS ix_threads_replies_tenant_created
  ON threads_replies (tenant_id, created_time DESC NULLS LAST);
CREATE INDEX IF NOT EXISTS ix_threads_replies_root
  ON threads_replies (account_id, root_post_id);
