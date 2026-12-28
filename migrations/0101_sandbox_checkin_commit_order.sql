-- phase: expand
-- Commit order for the sandbox worker authorization records (Live#1646 review): checked_at is the
-- request's clock, which same-millisecond and out-of-order heartbeats tie or invert. Check-ins of one
-- person take a per-subject lock before they write, so a sequence value drawn under it follows their
-- commit order: the latest record and the latest asset change are read by seq, never by the clock.
ALTER TABLE agent_sandbox_worker_checkins ADD COLUMN IF NOT EXISTS seq bigint GENERATED ALWAYS AS IDENTITY;
CREATE INDEX IF NOT EXISTS agent_sandbox_worker_checkins_subject_seq
    ON agent_sandbox_worker_checkins (subject, seq DESC);
