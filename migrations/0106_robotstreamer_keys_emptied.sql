-- phase: migrate
-- RobotStreamer support is removed: nothing reads robotstreamer_integrations any more. Its stored keys are emptied and
-- every row is switched off; the rows stay, and the table and its columns are dropped later by a contract migration
-- (docs/restreaming.md). Idempotent.
UPDATE robotstreamer_integrations SET token = NULL, enabled = 0 WHERE token IS NOT NULL OR enabled IS DISTINCT FROM 0;
