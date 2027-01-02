-- phase: expand
-- The RTMP door (server/streaming/rtmp-door.js, LIVE_RTMP_DOOR, off by default): OpenRestream holds OBS's connection
-- and pushes the stream to Live's loopback RTMP port under a one-time name Live gave for the key. The name survives a
-- restart of Live, so it is kept here, as a SHA-256 only, with the slot it stands for, a SHA-256 of the key it stood
-- for (a renewed key ends the name), OBS's address (for bans) and the stream it carried. A row goes 15 minutes after
-- its stream. A new table: the N-1 release neither reads nor writes it.
CREATE TABLE IF NOT EXISTS rtmp_door_names (
    name_hash text COLLATE "C" PRIMARY KEY,
    key_hash text COLLATE "C" NOT NULL,
    user_id bigint NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    managed_stream_id bigint REFERENCES managed_streams(id) ON DELETE CASCADE,
    address text COLLATE "C" NOT NULL,
    stream_id bigint,
    expires_ms bigint NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_rtmp_door_names_expires ON rtmp_door_names(expires_ms);
