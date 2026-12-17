-- phase: expand
-- Review-only D17 proposal. Not in migrations/ and no sequence number is reserved.
-- No service reads or writes this relation until the separate Media command is authenticated and live.
CREATE TABLE live_broadcast_end_intents (
    object_id text COLLATE "C" NOT NULL CHECK (object_id ~ '^med_[0-9A-HJKMNP-TV-Z]{26}$'),
    owner_subject text COLLATE "C" NOT NULL CHECK (owner_subject ~ '^usr_[0-9A-HJKMNP-TV-Z]{26}$'),
    request_key text COLLATE "C" NOT NULL CHECK (request_key ~ '^[A-Za-z0-9_-]{16,128}$'),
    expected_revision bigint NOT NULL CHECK (expected_revision > 0),
    queued_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
    delivered_at timestamptz,
    terminal_revision bigint,
    terminal_ended_at text COLLATE "C",
    PRIMARY KEY (object_id, owner_subject, request_key),
    CHECK ((delivered_at IS NULL AND terminal_revision IS NULL AND terminal_ended_at IS NULL) OR
           (delivered_at IS NOT NULL AND terminal_revision IS NOT NULL AND terminal_revision > expected_revision AND terminal_ended_at IS NOT NULL))
);
