-- phase: expand
-- The tier OpenVibe.AI says a metered run really ran on (its run's service_tier: standard, flex, batch, offpeak,
-- local), so the batch cost of completed runs can be compared with the ordinary runs before any saving is claimed
-- (server/ai/batch-savings.js, GET /api/admin/ai/batch-savings). NULL: the run did not say, or the row was metered
-- before this release; such a row is never counted as batch or as ordinary.
ALTER TABLE ai_usage ADD COLUMN IF NOT EXISTS service_tier text COLLATE "C";
