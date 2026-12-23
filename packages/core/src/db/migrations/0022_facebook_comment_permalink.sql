-- Migration 0022 — Facebook comment permalinks.
--
-- Graph returns the exact comment permalink (post URL + comment_id). Store it
-- so the Comments screen can link directly to the public post/comment.

ALTER TABLE facebook_comments
  ADD COLUMN IF NOT EXISTS permalink_url text;
