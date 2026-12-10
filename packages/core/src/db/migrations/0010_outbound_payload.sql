-- Migration 0010 — outbound deliveries carry their event.
--
-- Before this, outbound_deliveries stored only the event id and type, so the
-- worker had nothing to POST and fabricated an empty body. A consumer would be
-- woken with `tenant: { profileId: "", externalId: "" }` and no message.
--
-- The payload is stored with the delivery so a retry re-sends exactly what the
-- consumer was promised, even if Relay restarts in between.

ALTER TABLE outbound_deliveries ADD COLUMN IF NOT EXISTS payload jsonb;

-- Fan-out is not idempotent on its own: a retried fanOut for the same event and
-- endpoint must not create a second delivery.
CREATE UNIQUE INDEX IF NOT EXISTS ux_deliveries_endpoint_event
  ON outbound_deliveries (endpoint_id, event_id);
