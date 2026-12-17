-- phase: expand
-- Per-destination viewer peaks (12-16, the owner: viewers by destination): the most viewers a stream ever
-- had on each restream platform (Twitch, Kick, YouTube), kept for the streamer's dashboard. Written when a
-- live read sees a numeric platform count (OpenRestream's destination-viewers read, cached 60 s); a platform
-- that gives no number leaves no row. Only added: the previous release reads nothing of it.
CREATE TABLE IF NOT EXISTS stream_destination_peaks (
    stream_id bigint NOT NULL REFERENCES streams(id) ON DELETE CASCADE,
    platform text COLLATE "C" NOT NULL,
    peak_viewers bigint NOT NULL DEFAULT 0,
    updated_at text COLLATE "C" NOT NULL DEFAULT ov_now(),
    PRIMARY KEY (stream_id, platform)
);
