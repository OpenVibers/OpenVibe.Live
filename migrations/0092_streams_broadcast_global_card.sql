-- phase: expand
-- The global go-live card (server/streaming/live-global.js) is one attempt per broadcast. The broadcast's root row
-- records when that attempt settled (Chat acknowledged the line, Chat or Live refused it for good, or the broadcast's
-- window passed) and why, so a restart recovers only the unsettled attempts of broadcasts still live and never repeats
-- or revives a settled one. NULL: not settled (pending, retrying, or never scheduled).
ALTER TABLE streams ADD COLUMN IF NOT EXISTS broadcast_global_settled_at text;
ALTER TABLE streams ADD COLUMN IF NOT EXISTS broadcast_global_outcome text;
