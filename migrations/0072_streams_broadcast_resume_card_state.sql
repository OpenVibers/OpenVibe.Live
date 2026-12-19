-- phase: expand
-- Broadcast resume card delivery state: persist the authoritative Chat idempotency key and
-- frame before the first send (a rename must not change a retry's body), remember retryable
-- failures with a bounded next_at so they never starve newer cards, and record terminal
-- refusals separately from acknowledged sends.
ALTER TABLE streams ADD COLUMN IF NOT EXISTS broadcast_resume_key text;
ALTER TABLE streams ADD COLUMN IF NOT EXISTS broadcast_resume_payload text;
ALTER TABLE streams ADD COLUMN IF NOT EXISTS broadcast_resume_attempts bigint NOT NULL DEFAULT 0;
ALTER TABLE streams ADD COLUMN IF NOT EXISTS broadcast_resume_next_at text;
ALTER TABLE streams ADD COLUMN IF NOT EXISTS broadcast_resume_refused_at text;
