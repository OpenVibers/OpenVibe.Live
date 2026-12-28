-- phase: expand
-- One open request per video and channel. addRequest checks for the same video in the queue before it writes, but two
-- requests sent at once both pass that check before either row exists, so both were charged and both queued. A paid
-- request is written first as status 'failed', charge_state 'charging', so a charge still running counts here too.
-- addRequest inserts with ON CONFLICT DO NOTHING and answers "That media is already in the queue" before any charge.
--
-- Rows written before this release may already hold the same video twice. They stay as they are (they were paid for),
-- and the index covers only rows after the newest of them; the check in addRequest still sees the old ones. With no
-- such rows the floor is 0, so the index covers every row.
DO $$
DECLARE floor_id bigint;
BEGIN
    SELECT COALESCE(max(m.id), 0) INTO floor_id FROM media_requests m
     WHERE (m.status IN ('pending', 'playing') OR m.charge_state = 'charging')
       AND EXISTS (SELECT 1 FROM media_requests o
                    WHERE o.id <> m.id AND o.streamer_id = m.streamer_id AND o.canonical_url = m.canonical_url
                      AND (o.status IN ('pending', 'playing') OR o.charge_state = 'charging'));
    EXECUTE format('CREATE UNIQUE INDEX IF NOT EXISTS media_requests_one_active_url ON media_requests (streamer_id, canonical_url)'
        || ' WHERE (status IN (''pending'', ''playing'') OR charge_state = ''charging'') AND id > %s', floor_id);
END $$;
