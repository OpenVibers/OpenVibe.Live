-- phase: expand
-- Task CO (the owner): AI chat viewers count toward the shown live total, but storage keeps people and AI apart so
-- nothing is lost. streams.viewer_count/peak_viewers and viewer_snapshots.viewer_count stay human-only; AI live
-- counts, peaks, snapshots, analytics and five-minute samples record their own number beside them.
ALTER TABLE streams ADD COLUMN IF NOT EXISTS ai_viewer_count bigint DEFAULT 0;
ALTER TABLE streams ADD COLUMN IF NOT EXISTS ai_peak_viewers bigint DEFAULT 0;
ALTER TABLE viewer_snapshots ADD COLUMN IF NOT EXISTS ai_viewer_count bigint DEFAULT 0;
ALTER TABLE stream_analytics ADD COLUMN IF NOT EXISTS ai_peak_viewers bigint DEFAULT 0;
ALTER TABLE stream_analytics ADD COLUMN IF NOT EXISTS ai_avg_viewers double precision DEFAULT 0;
ALTER TABLE viewer_samples ADD COLUMN IF NOT EXISTS ai_viewers bigint NOT NULL DEFAULT 0;
