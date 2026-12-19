-- phase: expand
-- Before submission, freeze one VOD generation (including the unproved case).
-- The completed transcript's proof is separate: retries never borrow pending proof.
ALTER TABLE vod_ai_state ADD COLUMN IF NOT EXISTS ai_generation_attempt integer;
ALTER TABLE vod_ai_state ADD COLUMN IF NOT EXISTS ai_generation_token text;
ALTER TABLE vod_ai_state ADD COLUMN IF NOT EXISTS ai_generation_proof_json text;
ALTER TABLE vod_ai_state ADD COLUMN IF NOT EXISTS ai_proof_object_id text;
ALTER TABLE vod_ai_state ADD COLUMN IF NOT EXISTS ai_proof_revision text;
ALTER TABLE vod_ai_state ADD COLUMN IF NOT EXISTS ai_proof_sha256 text;
