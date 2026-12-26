-- phase: expand
-- A run the AI viewers' look pays for on the site's AI is held in ai_usage BEFORE it is sent (12-22, review of #1612):
-- the row is written with cost_usd = the ceiling the run is sent with (max_cost_usd), so every daily-cap read counts it
-- across a restart or a deploy, and it is settled to the run's known cost once the run is over. A run whose cost never
-- became known (no answer, a timeout, a 5xx, still running) keeps its ceiling counted for the day.
--   run_key           the idempotency key the run was sent with (OpenVibe.AI keeps it on the run, so the run can be found)
--   cost_ceiling_usd  the max_cost_usd the run was sent with
--   settled_at        when its known cost replaced the ceiling; NULL while held (or never known)
-- Older rows and every other row leave all three NULL. Code before this change reads the rows as plain spend.
ALTER TABLE ai_usage ADD COLUMN IF NOT EXISTS run_key text COLLATE "C";
ALTER TABLE ai_usage ADD COLUMN IF NOT EXISTS cost_ceiling_usd double precision;
ALTER TABLE ai_usage ADD COLUMN IF NOT EXISTS settled_at text COLLATE "C";
