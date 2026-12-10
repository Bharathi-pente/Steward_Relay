-- Migration 0004 — the rest of the schema.
--
-- Adds channels (accounts, credentials), access (users, memberships, api_keys),
-- inbox (conversations, messages), publishing (posts, post_targets, media),
-- idempotency, metering and analytics. Stage 1 grouped these into nine domains;
-- this is that plan made concrete.
--
-- Forward-only and safe to run twice (IF NOT EXISTS everywhere).

-- ───────────────────────────── access ─────────────────────────────

CREATE TABLE IF NOT EXISTS users (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  email             text NOT NULL,
  name              text,
  password_hash     text,
  email_verified_at timestamptz,
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now(),
  deleted_at        timestamptz
);
-- Case-insensitive: Ada@x.com and ada@x.com must not both register.
CREATE UNIQUE INDEX IF NOT EXISTS ix_users_email_lower ON users (lower(email));

CREATE TABLE IF NOT EXISTS memberships (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id  uuid NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  user_id    uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role       text NOT NULL DEFAULT 'agent',
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, user_id)
);

CREATE TABLE IF NOT EXISTS api_keys (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id        uuid NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  name             text NOT NULL,
  key_hash         text NOT NULL,
  key_prefix       text NOT NULL,
  scope            text NOT NULL DEFAULT 'tenant',
  profile_ids      uuid[],
  permission       text NOT NULL DEFAULT 'write',
  disabled_groups  text[] NOT NULL DEFAULT '{}',
  expires_at       timestamptz,
  last_used_at     timestamptz,
  revoked_at       timestamptz,
  created_at       timestamptz NOT NULL DEFAULT now(),
  UNIQUE (key_hash)
);
CREATE INDEX IF NOT EXISTS ix_api_keys_tenant ON api_keys (tenant_id, revoked_at);

CREATE TABLE IF NOT EXISTS audit_log (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id       uuid,
  actor_user_id   uuid,
  actor_api_key_id uuid,
  action          text NOT NULL,
  resource_type   text,
  resource_id     text,
  metadata        jsonb NOT NULL DEFAULT '{}',
  created_at      timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS ix_audit_tenant_time ON audit_log (tenant_id, created_at DESC);

-- ──────────────────────────── channels ────────────────────────────

CREATE TABLE IF NOT EXISTS accounts (
  id                   uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  profile_id           uuid NOT NULL REFERENCES profiles(id) ON DELETE RESTRICT,
  tenant_id            uuid NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  platform             text NOT NULL,
  platform_account_ref text NOT NULL,
  display_name         text,
  username             text,
  avatar_url           text,
  status               text NOT NULL DEFAULT 'pending',
  can_post             boolean NOT NULL DEFAULT false,
  can_fetch            boolean NOT NULL DEFAULT false,
  token_valid          boolean NOT NULL DEFAULT false,
  needs_reconnect      boolean NOT NULL DEFAULT false,
  issues               text[] NOT NULL DEFAULT '{}',
  capabilities         jsonb NOT NULL DEFAULT '{}',
  connected_at         timestamptz NOT NULL DEFAULT now(),
  disconnected_at      timestamptz,
  last_synced_at       timestamptz,
  created_at           timestamptz NOT NULL DEFAULT now(),
  updated_at           timestamptz NOT NULL DEFAULT now(),
  -- A double-connect must not fork one bot into two accounts.
  UNIQUE (platform, platform_account_ref)
);
CREATE INDEX IF NOT EXISTS ix_accounts_profile ON accounts (profile_id, platform);
CREATE INDEX IF NOT EXISTS ix_accounts_attention ON accounts (tenant_id)
  WHERE status IN ('needs_reconnect', 'restricted');

CREATE TABLE IF NOT EXISTS credentials (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id  uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  kind        text NOT NULL,
  ciphertext  bytea NOT NULL,
  nonce       bytea NOT NULL,
  tag         bytea NOT NULL,
  key_ref     text NOT NULL DEFAULT 'env:v1',
  scopes      text[],
  expires_at  timestamptz,
  rotated_at  timestamptz,
  created_at  timestamptz NOT NULL DEFAULT now(),
  -- Exactly one live credential per kind; rotation replaces the row.
  UNIQUE (account_id, kind)
);

CREATE TABLE IF NOT EXISTS connection_attempts (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  profile_id        uuid NOT NULL REFERENCES profiles(id) ON DELETE RESTRICT,
  platform          text NOT NULL,
  state             text NOT NULL DEFAULT 'pending',
  code_hash         text,
  state_token       text,
  instructions      jsonb,
  options           jsonb,
  result_account_id uuid,
  expires_at        timestamptz NOT NULL,
  completed_at      timestamptz,
  error_code        text,
  error_message     text,
  created_at        timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS ix_attempts_profile ON connection_attempts (profile_id, created_at DESC);
CREATE INDEX IF NOT EXISTS ix_attempts_open ON connection_attempts (expires_at)
  WHERE state IN ('pending', 'awaiting_code', 'awaiting_selection');

-- ───────────────────────────── inbox ─────────────────────────────

CREATE TABLE IF NOT EXISTS conversations (
  id                    uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id            uuid NOT NULL REFERENCES accounts(id) ON DELETE RESTRICT,
  profile_id            uuid NOT NULL REFERENCES profiles(id) ON DELETE RESTRICT,
  tenant_id             uuid NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  platform_thread_ref   text NOT NULL,
  participant           jsonb NOT NULL DEFAULT '{}',
  status                text NOT NULL DEFAULT 'active',
  control_owner         text,
  last_message_at       timestamptz NOT NULL DEFAULT now(),
  last_message_preview  text,
  unread_count          integer NOT NULL DEFAULT 0 CHECK (unread_count >= 0),
  created_at            timestamptz NOT NULL DEFAULT now(),
  updated_at            timestamptz NOT NULL DEFAULT now(),
  -- Backfill and webhook converge on the same row.
  UNIQUE (account_id, platform_thread_ref)
);
CREATE INDEX IF NOT EXISTS ix_conversations_inbox
  ON conversations (profile_id, last_message_at DESC);
CREATE INDEX IF NOT EXISTS ix_conversations_account
  ON conversations (account_id, last_message_at DESC);
CREATE INDEX IF NOT EXISTS ix_conversations_unread
  ON conversations (profile_id) WHERE unread_count > 0;

CREATE TABLE IF NOT EXISTS messages (
  id                   uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  conversation_id      uuid NOT NULL REFERENCES conversations(id) ON DELETE RESTRICT,
  account_id           uuid NOT NULL,
  profile_id           uuid NOT NULL,
  tenant_id            uuid NOT NULL,
  -- Null on OUR placeholder row until the provider event lands.
  platform_message_ref text,
  direction            text NOT NULL,
  status               text NOT NULL,
  body                 text,
  body_hash            bytea,
  attachments          jsonb NOT NULL DEFAULT '[]',
  sender_ref           text,
  sender_name          text,
  error_code           text,
  error_message        text,
  idempotency_key      text,
  sent_at              timestamptz NOT NULL DEFAULT now(),
  delivered_at         timestamptz,
  read_at              timestamptz,
  created_at           timestamptz NOT NULL DEFAULT now(),
  updated_at           timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS ix_messages_thread ON messages (conversation_id, sent_at, id);
-- A provider message id maps to exactly one row. Partial, so many placeholders coexist.
CREATE UNIQUE INDEX IF NOT EXISTS ux_messages_platform_ref
  ON messages (account_id, platform_message_ref) WHERE platform_message_ref IS NOT NULL;
CREATE INDEX IF NOT EXISTS ix_messages_placeholder
  ON messages (account_id, idempotency_key) WHERE platform_message_ref IS NULL;

-- ─────────────────────────── publishing ───────────────────────────

CREATE TABLE IF NOT EXISTS queues (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  profile_id uuid NOT NULL REFERENCES profiles(id) ON DELETE RESTRICT,
  name       text NOT NULL,
  timezone   text NOT NULL DEFAULT 'UTC',
  is_default boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS queue_slots (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  queue_id    uuid NOT NULL REFERENCES queues(id) ON DELETE CASCADE,
  day_of_week smallint NOT NULL CHECK (day_of_week BETWEEN 0 AND 6),
  time_of_day time NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  UNIQUE (queue_id, day_of_week, time_of_day)
);

CREATE TABLE IF NOT EXISTS posts (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  profile_id         uuid NOT NULL REFERENCES profiles(id) ON DELETE RESTRICT,
  tenant_id          uuid NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  content            text,
  content_hash       bytea NOT NULL,
  status             text NOT NULL DEFAULT 'pending',
  scheduled_for      timestamptz,
  timezone           text,
  queue_id           uuid REFERENCES queues(id) ON DELETE SET NULL,
  requires_approval  boolean NOT NULL DEFAULT false,
  approved_at        timestamptz,
  published_at       timestamptz,
  error_code         text,
  error_message      text,
  created_at         timestamptz NOT NULL DEFAULT now(),
  updated_at         timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS ix_posts_profile ON posts (profile_id, created_at DESC);
CREATE INDEX IF NOT EXISTS ix_posts_due ON posts (scheduled_for)
  WHERE status IN ('scheduled', 'pending_approval');

CREATE TABLE IF NOT EXISTS post_targets (
  post_id         uuid NOT NULL REFERENCES posts(id) ON DELETE CASCADE,
  account_id      uuid NOT NULL REFERENCES accounts(id) ON DELETE RESTRICT,
  platform        text NOT NULL,
  status          text NOT NULL DEFAULT 'pending',
  platform_post_ref text,
  platform_url    text,
  error_code      text,
  error_message   text,
  attempts        smallint NOT NULL DEFAULT 0,
  next_attempt_at timestamptz,
  content_hash    bytea NOT NULL,
  published_at    timestamptz,
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now(),
  -- One leg per account per post. Two legs would double-post.
  PRIMARY KEY (post_id, account_id)
);
-- The 24h duplicate-content guard is per ACCOUNT: the same text is legitimate
-- for two different customers.
CREATE INDEX IF NOT EXISTS ix_targets_fingerprint
  ON post_targets (account_id, content_hash, created_at DESC);
CREATE INDEX IF NOT EXISTS ix_targets_pending ON post_targets (next_attempt_at)
  WHERE status = 'pending';

CREATE TABLE IF NOT EXISTS media_assets (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id    uuid NOT NULL,
  profile_id   uuid,
  kind         text NOT NULL,
  content_type text NOT NULL,
  bytes        bigint NOT NULL CHECK (bytes > 0),
  checksum     text NOT NULL,
  storage_key  text NOT NULL,
  public_url   text,
  status       text NOT NULL DEFAULT 'temp',
  expires_at   timestamptz,
  promoted_at  timestamptz,
  created_at   timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS ix_media_expiry ON media_assets (expires_at) WHERE status = 'temp';

-- ────────────────────────── idempotency ──────────────────────────

CREATE TABLE IF NOT EXISTS idempotency_keys (
  scope         text NOT NULL,
  key           text NOT NULL,
  request_hash  bytea,
  status_code   smallint NOT NULL,
  response_body jsonb,
  resource_id   uuid,
  created_at    timestamptz NOT NULL DEFAULT now(),
  expires_at    timestamptz NOT NULL,
  PRIMARY KEY (scope, key)
);
CREATE INDEX IF NOT EXISTS ix_idem_expiry ON idempotency_keys (expires_at);

-- ───────────────────────── outbound events ────────────────────────

CREATE TABLE IF NOT EXISTS webhook_endpoints (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id        uuid NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  url              text NOT NULL,
  secret_ciphertext bytea NOT NULL,
  event_types      text[] NOT NULL DEFAULT '{}',
  profile_ids      uuid[],
  account_ids      uuid[],
  is_active        boolean NOT NULL DEFAULT true,
  failure_streak   smallint NOT NULL DEFAULT 0,
  disabled_reason  text,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS ix_endpoints_active ON webhook_endpoints (tenant_id, is_active);

CREATE TABLE IF NOT EXISTS outbound_deliveries (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  endpoint_id      uuid NOT NULL REFERENCES webhook_endpoints(id) ON DELETE CASCADE,
  event_id         text NOT NULL,
  event_type       text NOT NULL,
  status           text NOT NULL DEFAULT 'pending',
  attempts         smallint NOT NULL DEFAULT 0,
  response_code    smallint,
  response_snippet text,
  next_attempt_at  timestamptz,
  delivered_at     timestamptz,
  created_at       timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS ix_deliveries_pending ON outbound_deliveries (next_attempt_at)
  WHERE status = 'pending';

CREATE TABLE IF NOT EXISTS dead_letters (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  kind        text NOT NULL,
  ref_id      text NOT NULL,
  tenant_id   uuid,
  payload     jsonb,
  error       text,
  attempts    smallint NOT NULL DEFAULT 0,
  created_at  timestamptz NOT NULL DEFAULT now(),
  replayed_at timestamptz
);
CREATE INDEX IF NOT EXISTS ix_dead_letters_open ON dead_letters (created_at)
  WHERE replayed_at IS NULL;

-- ──────────────────────────── analytics ───────────────────────────

CREATE TABLE IF NOT EXISTS post_metrics (
  post_target_id  uuid NOT NULL,
  date            date NOT NULL,
  account_id      uuid NOT NULL,
  platform        text NOT NULL,
  likes           bigint NOT NULL DEFAULT 0,
  comments        bigint NOT NULL DEFAULT 0,
  shares          bigint NOT NULL DEFAULT 0,
  saves           bigint NOT NULL DEFAULT 0,
  impressions     bigint NOT NULL DEFAULT 0,
  reach           bigint NOT NULL DEFAULT 0,
  clicks          bigint NOT NULL DEFAULT 0,
  views           bigint NOT NULL DEFAULT 0,
  engagement_rate numeric(6, 2),
  extra           jsonb NOT NULL DEFAULT '{}',
  sync_status     text NOT NULL DEFAULT 'pending',
  updated_at      timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (post_target_id, date)
);

CREATE TABLE IF NOT EXISTS analytics_daily (
  profile_id       uuid NOT NULL,
  date             date NOT NULL,
  platform         text NOT NULL,
  -- Part of the key on purpose: "what I published" and "engagement I received"
  -- are different questions over the same day and must not overwrite each other.
  attribution      text NOT NULL,
  impressions      bigint NOT NULL DEFAULT 0,
  reach            bigint NOT NULL DEFAULT 0,
  likes            bigint NOT NULL DEFAULT 0,
  comments         bigint NOT NULL DEFAULT 0,
  shares           bigint NOT NULL DEFAULT 0,
  saves            bigint NOT NULL DEFAULT 0,
  clicks           bigint NOT NULL DEFAULT 0,
  views            bigint NOT NULL DEFAULT 0,
  followers_gained bigint NOT NULL DEFAULT 0,
  extra            jsonb NOT NULL DEFAULT '{}',
  PRIMARY KEY (profile_id, date, platform, attribution)
);

CREATE TABLE IF NOT EXISTS account_followers (
  account_id uuid NOT NULL,
  date       date NOT NULL,
  followers  integer NOT NULL,
  gained     integer NOT NULL DEFAULT 0,
  PRIMARY KEY (account_id, date)
);

CREATE TABLE IF NOT EXISTS analytics_sync_state (
  scope           text NOT NULL,
  scope_id        uuid NOT NULL,
  last_sync_at    timestamptz,
  data_as_of      timestamptz,
  backfill_pending boolean NOT NULL DEFAULT false,
  last_error      text,
  PRIMARY KEY (scope, scope_id)
);

-- ───────────────────────────── metering ───────────────────────────

CREATE TABLE IF NOT EXISTS usage_records (
  id          bigserial PRIMARY KEY,
  tenant_id   uuid NOT NULL,
  profile_id  uuid,
  metric      text NOT NULL,
  quantity    numeric(18, 4) NOT NULL,
  occurred_at timestamptz NOT NULL DEFAULT now(),
  source_ref  text
);
CREATE INDEX IF NOT EXISTS ix_usage_tenant_time ON usage_records (tenant_id, occurred_at);
CREATE INDEX IF NOT EXISTS ix_usage_profile_metric ON usage_records (profile_id, metric, occurred_at);
