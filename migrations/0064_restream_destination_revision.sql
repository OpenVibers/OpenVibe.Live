-- phase: expand
-- Optimistic revision for restream destination writes (12-18): a Retry that finishes after the owner reconnects a
-- different channel or edits the destination must not write the old channel's stream key onto it.
ALTER TABLE restream_destinations ADD COLUMN IF NOT EXISTS revision bigint NOT NULL DEFAULT 1;
