-- Migration 0014 — media bytes and post/media association.
--
-- The POC stores image bytes in Postgres instead of an object store: no extra
-- infrastructure, and the worker can hand bytes straight to an adapter. The
-- production path swaps media_blobs for S3; post_media stays the same.

CREATE TABLE IF NOT EXISTS media_blobs (
  asset_id uuid PRIMARY KEY REFERENCES media_assets(id) ON DELETE CASCADE,
  data     bytea NOT NULL
);

CREATE TABLE IF NOT EXISTS post_media (
  post_id  uuid NOT NULL REFERENCES posts(id) ON DELETE CASCADE,
  asset_id uuid NOT NULL REFERENCES media_assets(id) ON DELETE RESTRICT,
  position smallint NOT NULL DEFAULT 0,
  PRIMARY KEY (post_id, asset_id)
);

CREATE INDEX IF NOT EXISTS ix_post_media_post ON post_media (post_id, position);
