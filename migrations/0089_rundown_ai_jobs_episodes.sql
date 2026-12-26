-- phase: expand
-- The Rundown's episode write-ups may wait in OpenVibe.AI's batch class too (server/rundown/desk.js,
-- RUNDOWN_EPISODE_BATCH=on, off by default): a row of kind 'episode' keeps the pending run of one stream's write-up
-- (item_id is the stream's id). The release before this reads every open row as a topic, so the switch stays off
-- until a rollback past this release is ruled out.
ALTER TABLE rundown_ai_jobs DROP CONSTRAINT IF EXISTS rundown_ai_jobs_kind_check;
ALTER TABLE rundown_ai_jobs ADD CONSTRAINT rundown_ai_jobs_kind_check CHECK (kind IN ('topic', 'episode'));
