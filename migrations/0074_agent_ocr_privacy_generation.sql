-- phase: expand
-- A Live-local generation changes with the privacy boundary even when Events is disabled.
-- It is written with the original row, not by a subscriber, and ordinary thumbnail/voice/metadata writes do not bump it.
ALTER TABLE agent_streams ADD COLUMN ocr_privacy_generation bigint NOT NULL DEFAULT 0;

CREATE FUNCTION bump_agent_ocr_privacy_generation() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    NEW.ocr_privacy_generation := OLD.ocr_privacy_generation + 1;
    RETURN NEW;
END;
$$;

CREATE TRIGGER agent_ocr_privacy_generation BEFORE UPDATE OF curtain_up, visibility, state ON agent_streams
FOR EACH ROW WHEN (
    OLD.curtain_up IS DISTINCT FROM NEW.curtain_up OR
    OLD.visibility IS DISTINCT FROM NEW.visibility OR
    OLD.state IS DISTINCT FROM NEW.state
)
EXECUTE FUNCTION bump_agent_ocr_privacy_generation();
