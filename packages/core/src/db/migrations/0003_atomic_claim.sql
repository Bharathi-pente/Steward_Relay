-- Migration 0003 — atomic claim.
--
-- The worker cannot match a row by `received_at = $1`: Postgres stores
-- microseconds and a JS Date only carries milliseconds, so equality never
-- holds and the same event is re-claimed forever.
--
-- Claiming is therefore done inside Postgres with UPDATE ... RETURNING, which
-- also makes the claim safe under multiple worker replicas.

ALTER TABLE webhook_events ADD COLUMN IF NOT EXISTS claimed_at timestamptz;

CREATE INDEX IF NOT EXISTS ix_events_claimable
  ON webhook_events (received_at)
  WHERE applied_at IS NULL AND dead_lettered_at IS NULL AND claimed_at IS NULL;
