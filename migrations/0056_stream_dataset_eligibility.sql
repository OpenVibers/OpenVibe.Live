-- phase: expand
-- Producer-verified public-dataset eligibility for one live stream session (OpenVibe.Report public dataset).
-- Written when Live queues live.stream.started; disqualifying changes during the session permanently set
-- public_whole_session=false, even if reverted before End. A missing row is unknown and never affirmative at End.
CREATE TABLE IF NOT EXISTS stream_dataset_eligibility (
    stream_id             bigint PRIMARY KEY REFERENCES streams(id) ON DELETE CASCADE,
    eligible_at_start     boolean NOT NULL,
    public_whole_session  boolean NOT NULL,
    recorded_at           timestamptz NOT NULL DEFAULT now()
);

-- True when applied labels are unknown or contain 18+. Unknown/malformed label JSON is never affirmative.
CREATE OR REPLACE FUNCTION stream_dataset_labels_disqualifying(labels jsonb) RETURNS boolean
LANGUAGE plpgsql IMMUTABLE AS $$
DECLARE
    part jsonb;
    elem jsonb;
BEGIN
    IF labels IS NULL OR jsonb_typeof(labels) <> 'object' THEN RETURN true; END IF;
    part := labels->'labels';
    IF part IS NULL OR jsonb_typeof(part) <> 'array' THEN RETURN true; END IF;
    IF part ? '18+' THEN RETURN true; END IF;
    FOR elem IN SELECT value FROM jsonb_array_elements(part) LOOP
        IF jsonb_typeof(elem) <> 'string' OR (elem #>> '{}') NOT IN ('nudity', 'language', 'graphic', '18+', 'flashing', 'spoilers') THEN
            RETURN true;
        END IF;
    END LOOP;
    IF labels ? 'suggested' THEN
        part := labels->'suggested';
        IF part IS NULL OR jsonb_typeof(part) <> 'array' THEN RETURN true; END IF;
        FOR elem IN SELECT value FROM jsonb_array_elements(part) LOOP
            IF jsonb_typeof(elem) <> 'string' OR (elem #>> '{}') NOT IN ('nudity', 'language', 'graphic', '18+', 'flashing', 'spoilers') THEN
                RETURN true;
            END IF;
        END LOOP;
    END IF;
    RETURN false;
END $$;

CREATE OR REPLACE FUNCTION stream_dataset_guard_streams() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    IF NEW.is_nsfw IS DISTINCT FROM OLD.is_nsfw AND (NEW.is_nsfw IS NULL OR NEW.is_nsfw <> 0) THEN
        UPDATE stream_dataset_eligibility SET public_whole_session = false WHERE stream_id = NEW.id;
    END IF;
    IF NEW.content_labels IS DISTINCT FROM OLD.content_labels AND stream_dataset_labels_disqualifying(NEW.content_labels) THEN
        UPDATE stream_dataset_eligibility SET public_whole_session = false WHERE stream_id = NEW.id;
    END IF;
    RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS stream_dataset_guard_streams_trg ON streams;
CREATE TRIGGER stream_dataset_guard_streams_trg
    AFTER UPDATE OF is_nsfw, content_labels ON streams
    FOR EACH ROW EXECUTE FUNCTION stream_dataset_guard_streams();

CREATE OR REPLACE FUNCTION stream_dataset_guard_users() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    IF NEW.is_banned IS NULL OR NEW.is_banned <> 0 OR NEW.is_test IS NULL OR NEW.is_test <> 0 OR NEW.deleted_at IS NOT NULL THEN
        UPDATE stream_dataset_eligibility SET public_whole_session = false
            WHERE stream_id IN (SELECT id FROM streams WHERE user_id = NEW.id AND is_live = 1);
    END IF;
    RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS stream_dataset_guard_users_trg ON users;
CREATE TRIGGER stream_dataset_guard_users_trg
    AFTER UPDATE OF is_banned, is_test, deleted_at ON users
    FOR EACH ROW EXECUTE FUNCTION stream_dataset_guard_users();

CREATE OR REPLACE FUNCTION stream_dataset_guard_channels() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    IF NEW.force_nsfw IS NULL OR NEW.force_nsfw <> 0 OR NEW.is_nsfw IS NULL OR NEW.is_nsfw <> 0 THEN
        UPDATE stream_dataset_eligibility SET public_whole_session = false
            WHERE stream_id IN (SELECT id FROM streams WHERE user_id = NEW.user_id AND is_live = 1);
    END IF;
    RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS stream_dataset_guard_channels_trg ON channels;
CREATE TRIGGER stream_dataset_guard_channels_trg
    AFTER UPDATE OF force_nsfw, is_nsfw ON channels
    FOR EACH ROW EXECUTE FUNCTION stream_dataset_guard_channels();

CREATE OR REPLACE FUNCTION stream_dataset_guard_managed() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    IF (NEW.kind IS DISTINCT FROM OLD.kind)
        OR (NEW.is_nsfw IS DISTINCT FROM OLD.is_nsfw AND (NEW.is_nsfw IS NULL OR NEW.is_nsfw <> 0))
        OR (NEW.content_labels IS DISTINCT FROM OLD.content_labels AND stream_dataset_labels_disqualifying(NEW.content_labels)) THEN
        UPDATE stream_dataset_eligibility SET public_whole_session = false
            WHERE stream_id IN (SELECT id FROM streams WHERE managed_stream_id = NEW.id AND is_live = 1);
    END IF;
    RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS stream_dataset_guard_managed_trg ON managed_streams;
CREATE TRIGGER stream_dataset_guard_managed_trg
    AFTER UPDATE OF kind, is_nsfw, content_labels ON managed_streams
    FOR EACH ROW EXECUTE FUNCTION stream_dataset_guard_managed();

CREATE OR REPLACE FUNCTION stream_dataset_guard_agent() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    IF NEW.visibility IS DISTINCT FROM 'public' THEN
        UPDATE stream_dataset_eligibility SET public_whole_session = false
            WHERE stream_id IN (SELECT id FROM streams WHERE managed_stream_id = NEW.managed_stream_id AND is_live = 1);
    END IF;
    RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS stream_dataset_guard_agent_trg ON agent_streams;
CREATE TRIGGER stream_dataset_guard_agent_trg
    AFTER UPDATE OF visibility ON agent_streams
    FOR EACH ROW EXECUTE FUNCTION stream_dataset_guard_agent();
