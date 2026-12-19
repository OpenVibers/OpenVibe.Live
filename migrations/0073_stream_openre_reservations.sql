-- phase: expand
-- Remember which rows were only reserved for OpenRestream even if the slot
-- later moves to native Live. A signed binding or first native media still
-- proves publication; a heartbeat and an expired reservation do not.
CREATE TABLE IF NOT EXISTS stream_openre_reservations (
    stream_id bigint PRIMARY KEY REFERENCES streams(id) ON DELETE CASCADE
);
