-- phase: expand
-- Consent generation for AI derivation: every actual opt-out or opt-in of
-- channels.ai_derivation_enabled bumps it atomically. In-flight stream-memory work snapshots the
-- generation and may not commit or invoke downstream work after a consent change (even an
-- opt-out followed by opt-in that returns the flag to 1) because the old capture was observed
-- under an earlier consent state. A BEFORE UPDATE trigger covers direct writes as well as
-- updateChannel(); inserts and unchanged saves keep the default/current generation.
ALTER TABLE channels ADD COLUMN IF NOT EXISTS ai_derivation_generation bigint NOT NULL DEFAULT 1;
CREATE OR REPLACE FUNCTION channels_bump_ai_derivation_generation() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF NEW.ai_derivation_enabled IS DISTINCT FROM OLD.ai_derivation_enabled THEN
        NEW.ai_derivation_generation := COALESCE(OLD.ai_derivation_generation, 1) + 1;
    END IF;
    RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS channels_bump_ai_derivation_generation_trg ON channels;
CREATE TRIGGER channels_bump_ai_derivation_generation_trg
    BEFORE UPDATE ON channels
    FOR EACH ROW EXECUTE FUNCTION channels_bump_ai_derivation_generation();
