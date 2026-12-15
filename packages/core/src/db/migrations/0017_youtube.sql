-- Migration 0017 — YouTube video publishing.
--
-- Platform-specific post metadata (title, privacy, category, made-for-kids)
-- travels with the post. The processing table keeps YouTube's asynchronous
-- upload/processing state separate from Relay's delivery status.

ALTER TABLE posts ADD COLUMN IF NOT EXISTS options jsonb NOT NULL DEFAULT '{}';

CREATE TABLE IF NOT EXISTS youtube_videos (
  post_id           uuid NOT NULL REFERENCES posts(id) ON DELETE CASCADE,
  account_id        uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  video_id          text NOT NULL,
  title             text,
  privacy_status    text,
  upload_status     text,
  processing_status text,
  last_polled_at    timestamptz,
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (post_id, account_id)
);

CREATE INDEX IF NOT EXISTS ix_youtube_videos_id ON youtube_videos (video_id);
CREATE INDEX IF NOT EXISTS ix_youtube_videos_poll ON youtube_videos (last_polled_at);
