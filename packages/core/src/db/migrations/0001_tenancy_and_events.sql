-- Migration 0001 — tenancy spine and the event backbone.
--
-- Forward-only and safe to run twice. `webhook_events` is declaratively
-- partitioned by month, which Drizzle cannot express, so this file is
-- hand-written and must not be regenerated.

CREATE TABLE IF NOT EXISTS tenants (
  id                      uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name                    text NOT NULL,
  status                  text NOT NULL DEFAULT 'active',
  plan                    text NOT NULL DEFAULT 'standard',
  zero_retention          boolean NOT NULL DEFAULT false,
  message_retention_days  smallint,
  created_at              timestamptz NOT NULL DEFAULT now(),
  updated_at              timestamptz NOT NULL DEFAULT now(),
  deleted_at              timestamptz
);

CREATE TABLE IF NOT EXISTS profiles (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id   uuid NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  external_id text NOT NULL,
  name        text NOT NULL,
  timezone    text NOT NULL DEFAULT 'UTC',
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now(),
  deleted_at  timestamptz
);

CREATE INDEX IF NOT EXISTS ix_profiles_tenant_external_id
  ON profiles (tenant_id, external_id);
CREATE INDEX IF NOT EXISTS ix_profiles_tenant_deleted
  ON profiles (tenant_id, deleted_at);

-- The backbone. Primary key includes the partition key, which Postgres requires.
CREATE TABLE IF NOT EXISTS webhook_events (
  id                text NOT NULL,
  received_at       timestamptz NOT NULL DEFAULT now(),
  tenant_id         uuid,
  profile_id        uuid,
  account_id        uuid,
  platform          text NOT NULL,
  event_name        text NOT NULL,
  payload           jsonb,
  payload_pruned_at timestamptz,
  applied_at        timestamptz,
  attempts          smallint NOT NULL DEFAULT 0,
  last_error        text,
  next_attempt_at   timestamptz,
  dead_lettered_at  timestamptz,
  PRIMARY KEY (id, received_at)
) PARTITION BY RANGE (received_at);

-- Bootstrap partitions: current month plus the next two, so a fresh checkout
-- can accept traffic without waiting for the maintenance job.
DO $$
DECLARE
  start_date date := date_trunc('month', now())::date;
  i int;
BEGIN
  FOR i IN 0..2 LOOP
    EXECUTE format(
      'CREATE TABLE IF NOT EXISTS webhook_events_%s PARTITION OF webhook_events
         FOR VALUES FROM (%L) TO (%L)',
      to_char(start_date + (i || ' month')::interval, 'YYYY_MM'),
      start_date + (i || ' month')::interval,
      start_date + ((i + 1) || ' month')::interval
    );
  END LOOP;
END $$;

CREATE INDEX IF NOT EXISTS ix_events_unapplied
  ON webhook_events (next_attempt_at)
  WHERE applied_at IS NULL AND dead_lettered_at IS NULL;

CREATE INDEX IF NOT EXISTS ix_events_tenant
  ON webhook_events (tenant_id, received_at DESC);
