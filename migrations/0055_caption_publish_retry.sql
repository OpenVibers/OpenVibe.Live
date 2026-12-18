-- phase: expand
-- M33 Review 7: persisted bounded retry for registering the source captions track with
-- OpenVibe.AI after a transcript lands (server/ai/ai-media-analyze.js). Attempts/next_at
-- drive the backfill sweep's registration-only retries (never a re-transcription);
-- caption_publish_lang names the track being registered.
ALTER TABLE vod_ai_state ADD COLUMN caption_publish_attempts bigint NOT NULL DEFAULT 0;
ALTER TABLE vod_ai_state ADD COLUMN caption_publish_next_at text COLLATE "C";
ALTER TABLE vod_ai_state ADD COLUMN caption_publish_lang text COLLATE "C";
ALTER TABLE clip_ai_state ADD COLUMN caption_publish_attempts bigint NOT NULL DEFAULT 0;
ALTER TABLE clip_ai_state ADD COLUMN caption_publish_next_at text COLLATE "C";
ALTER TABLE clip_ai_state ADD COLUMN caption_publish_lang text COLLATE "C";
