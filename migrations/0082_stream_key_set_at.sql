-- phase: expand
-- When each slot's stream key was last set. Until 2026-09-17, GET /api/streams/channel/:username returned every slot's
-- stream_key (SECURITY_AUDIT.md §2): a key never replaced since then may still be one that was public. Live kept no
-- record of key changes, so the owner could not tell. From here on the database stamps every key write itself, from any
-- code path (a new slot, "New key" on the Go Live page, a move to OpenRe.Stream, the release still running beside this
-- one), and GET /api/admin/security/stream-key-exposure counts the slots with no stamp. Rows made before this migration
-- have none: their key may still be the exposed one until its streamer presses "New key". Keys are never read here.
ALTER TABLE managed_streams ADD COLUMN IF NOT EXISTS stream_key_set_at text COLLATE "C" DEFAULT NULL;

CREATE OR REPLACE FUNCTION managed_streams_stamp_key() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF TG_OP = 'UPDATE' AND NEW.stream_key IS NOT DISTINCT FROM OLD.stream_key THEN
        -- The stamp moves only with the key: nobody marks an old key as replaced.
        NEW.stream_key_set_at := OLD.stream_key_set_at;
    ELSIF NEW.stream_key IS NULL THEN
        NEW.stream_key_set_at := NULL;
    ELSE
        NEW.stream_key_set_at := ov_now();
    END IF;
    RETURN NEW;
END;
$$;

DO $do$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'managed_streams_key_stamp' AND tgrelid = 'managed_streams'::regclass) THEN
        CREATE TRIGGER managed_streams_key_stamp BEFORE INSERT OR UPDATE OF stream_key, stream_key_set_at ON managed_streams
            FOR EACH ROW EXECUTE FUNCTION managed_streams_stamp_key();
    END IF;
END;
$do$;
