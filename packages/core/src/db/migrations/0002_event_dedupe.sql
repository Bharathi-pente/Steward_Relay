-- Migration 0002 — global event dedupe.
--
-- `webhook_events` is partitioned by month, so Postgres requires the partition
-- key in every unique constraint: the composite primary key there can never
-- catch a replay, because `received_at` differs on every delivery.
--
-- This small, non-partitioned table exists purely so dedupe is GLOBAL rather
-- than per-partition. It holds ids only, so it stays cheap to keep and prune.

CREATE TABLE IF NOT EXISTS webhook_event_ids (
  id          text PRIMARY KEY,
  platform    text NOT NULL,
  received_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS ix_event_ids_received
  ON webhook_event_ids (received_at DESC);
