-- phase: expand
-- Durable broadcast identity (continuity): streams.broadcast_id groups the parts
-- of one broadcast -- a resumed part created after an unexpected end inside the
-- 30-minute grace joins the previous stream's broadcast, so go-live announces
-- and chat live-lines dedupe per broadcast across restarts, not per process.
-- Nullable: pre-existing rows resolve from the ended-stream chain on announce.
ALTER TABLE streams ADD COLUMN IF NOT EXISTS broadcast_id bigint;
