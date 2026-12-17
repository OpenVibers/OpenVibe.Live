-- phase: expand
-- Counts admitted attempts, including refused, failed and ambiguous calls.
CREATE TABLE IF NOT EXISTS stream_auto_title_attempt (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    stream_id bigint NOT NULL REFERENCES streams(id) ON DELETE CASCADE,
    attempt_ms bigint NOT NULL CHECK (attempt_ms > 0)
);
CREATE INDEX IF NOT EXISTS stream_auto_title_attempt_budget_idx
    ON stream_auto_title_attempt (stream_id, attempt_ms DESC, id DESC);
CREATE INDEX IF NOT EXISTS stream_auto_title_attempt_prune_idx
    ON stream_auto_title_attempt (attempt_ms, id);
