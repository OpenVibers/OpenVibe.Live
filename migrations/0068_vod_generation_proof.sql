-- phase: expand
-- Generation proof for VOD captions/descriptions stamps (Live #1541): the proof captured
-- before analysis (resolved object, clock identity, source revision) persisted ON the
-- vod_ai_state row in the same write as the transcript it describes, so a registration
-- retry stamps the generation that produced the stored words -- never a replacement
-- run's proof held only in process memory. NULL = unstamped (pre-proof transcripts).
ALTER TABLE vod_ai_state ADD COLUMN IF NOT EXISTS ai_proof_object_id text;
ALTER TABLE vod_ai_state ADD COLUMN IF NOT EXISTS ai_proof_clock text;
ALTER TABLE vod_ai_state ADD COLUMN IF NOT EXISTS ai_proof_revision text;
