-- phase: expand
-- Remember which rows were only reserved for OpenRestream even if the slot
-- later moves to native Live. A signed binding or first native media still
-- proves publication; a heartbeat and an expired reservation do not.
CREATE TABLE IF NOT EXISTS stream_openre_reservations (
    stream_id bigint PRIMARY KEY REFERENCES streams(id) ON DELETE CASCADE,
    published_at text COLLATE "C"
);

-- Legacy reservations have no marker; one prior binding is enough to prove the slot's ingest history.
CREATE INDEX IF NOT EXISTS idx_openre_sessions_managed_stream ON openre_sessions(managed_stream_id);
