-- phase: expand
-- Clip generation proof (#692 clip gating): the verified snapshot a clip analysis
-- ran on (plan + stamp + proven object) persisted beside transcript_attempts, and
-- the transcript generation that produced the stored transcript. Publication
-- stamps only while proof attempt == transcript generation, so a restart, a moved
-- attempt counter, or a newer run can never attach a replacement's proof to an
-- older transcript. Nullable, no rewrite.
ALTER TABLE clip_ai_state ADD COLUMN IF NOT EXISTS ai_proof_attempt bigint;
ALTER TABLE clip_ai_state ADD COLUMN IF NOT EXISTS ai_proof_plan text COLLATE "C";
ALTER TABLE clip_ai_state ADD COLUMN IF NOT EXISTS ai_proof_stamp text COLLATE "C";
ALTER TABLE clip_ai_state ADD COLUMN IF NOT EXISTS ai_proof_object_id text COLLATE "C";
ALTER TABLE clip_ai_state ADD COLUMN IF NOT EXISTS ai_transcript_generation bigint;
ALTER TABLE clip_ai_state ADD COLUMN IF NOT EXISTS ai_analyzed_sha256 text COLLATE "C";
