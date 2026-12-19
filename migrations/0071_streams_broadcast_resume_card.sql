-- phase: expand
-- A resumed part's quiet resume card is tracked separately from the one-time announcement
-- claim, so a failed lookup, delivery, or process restart retries the same Chat idempotency key
-- until Chat acknowledges the persisted stream-event. broadcast_resume_pending is set with the
-- claim (atomically), and cleared only when Chat answers with the event id.
ALTER TABLE streams ADD COLUMN IF NOT EXISTS broadcast_resume_pending smallint NOT NULL DEFAULT 0;
ALTER TABLE streams ADD COLUMN IF NOT EXISTS broadcast_resume_sent_at text;
