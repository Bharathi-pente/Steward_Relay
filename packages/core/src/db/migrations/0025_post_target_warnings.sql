-- Migration 0025 — Non-fatal publish warnings (e.g. Facebook tags skipped).
--
-- A target can be published while a secondary action such as people tagging
-- was rejected by the provider. Keep that separate from error_* so the post
-- stays published and the UI can explain what was skipped.

ALTER TABLE post_targets
  ADD COLUMN IF NOT EXISTS warning_code text;

ALTER TABLE post_targets
  ADD COLUMN IF NOT EXISTS warning_message text;
