-- phase: expand
-- Who came from where, after a stream (LIVE_AUDIENCE_RECAP, off to begin with; server/openre/audience-recap.js).
-- OpenRestream's openre.session.audience event (OpenRestream #729) gives each place's totals once a session it counted
-- has ended: OpenVibe and each platform the stream went to, with viewers on average and at most, minutes watched
-- (an estimate) and chat counts. Live keeps that one answer per session for the stream's recap card. Counts only:
-- no name, no chat text. A number a place did not give stays null. It goes with the stream, and after 180 days.
CREATE TABLE IF NOT EXISTS openre_session_audience (
    session_id text COLLATE "C" PRIMARY KEY,
    stream_id bigint NOT NULL REFERENCES streams(id) ON DELETE CASCADE,
    openre_stream_id text COLLATE "C" NOT NULL,
    minutes integer NOT NULL DEFAULT 0,
    places jsonb NOT NULL DEFAULT '[]'::jsonb,
    received_at text COLLATE "C" NOT NULL DEFAULT ov_now()
);
CREATE INDEX IF NOT EXISTS idx_openre_session_audience_stream ON openre_session_audience(stream_id);
CREATE INDEX IF NOT EXISTS idx_openre_session_audience_received ON openre_session_audience(received_at);
