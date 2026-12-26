-- phase: expand
-- Provenance for stream memories: `source` says where the visual observation came from.
--   'live'      — a verified live frame capture, with captured_at set to the frame observation time;
--   'recording' — VOD/clip/backfill analysis (server/ai/media-analysis.js);
--   'cached'    — a cached thumbnail fallback with no verified observation clock;
--   'unverified' — capture time or current broadcast could not be verified at write time.
-- NULL means a legacy/unknown row; it is never treated as a live observation. Nullable, no default: the N-1
-- release neither reads nor writes it.
ALTER TABLE stream_memories ADD COLUMN IF NOT EXISTS source text COLLATE "C";
-- NULL is unknown, '[]' is explicitly empty. Keep the legacy tags field unchanged for other readers.
ALTER TABLE stream_memories ADD COLUMN IF NOT EXISTS scene_tags text COLLATE "C";
ALTER TABLE stream_memories ADD COLUMN IF NOT EXISTS scene_broadcast_id bigint;
CREATE INDEX IF NOT EXISTS idx_stream_memories_live_captured
    ON stream_memories (stream_id, captured_at DESC) WHERE source = 'live' AND scene_tags IS NOT NULL;
