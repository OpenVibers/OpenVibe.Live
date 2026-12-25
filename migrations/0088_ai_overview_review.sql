-- phase: expand
-- A refused summary held for moderator review (plan new 174, 2026-12-22), kept on the recording's own AI state row so
-- the hold outlives a failed queue write and binds to the content it was refused for. ai_overview_review is the review's
-- id: set once, by the analysis generation that still owns the row (an attempt-guarded write, so a stale result sets
-- nothing); a replay of the same content finds it set and adds no second review; a clip trimmed in place clears it with
-- the rest of its state (db.setClipAiWindow), so the replacement's refusal is a review of its own. While it is set the
-- AI overview is not published and the overview sweeps skip the row (speech-to-text is still retried while the
-- transcript is missing). The queue row is transcript_flags (reason 'summary', source '<kind>:<id>#<review>'); one a
-- failed write left out is written by the backfill tick from these columns. Older releases never read them.
ALTER TABLE vod_ai_state ADD COLUMN IF NOT EXISTS ai_overview_review text COLLATE "C";
ALTER TABLE vod_ai_state ADD COLUMN IF NOT EXISTS ai_overview_review_rule text COLLATE "C";
ALTER TABLE vod_ai_state ADD COLUMN IF NOT EXISTS ai_overview_review_user bigint;
ALTER TABLE clip_ai_state ADD COLUMN IF NOT EXISTS ai_overview_review text COLLATE "C";
ALTER TABLE clip_ai_state ADD COLUMN IF NOT EXISTS ai_overview_review_rule text COLLATE "C";
ALTER TABLE clip_ai_state ADD COLUMN IF NOT EXISTS ai_overview_review_user bigint;
