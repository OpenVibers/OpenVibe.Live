-- phase: expand
-- Auto title (12-11; the owner: "replace this whole thing [Suggest] with an auto title AI feature … refresh it every so
-- often … have historical titles … add that to their timeline … adjust your own prompt"). server/streaming/auto-title.js.
--   stream_auto_title     a slot's choice: on or off, the streamer's own instructions, how often (minutes)
--   stream_title_history  every title a slot's stream had: the streamer's own, the start title, the auto ones
CREATE TABLE IF NOT EXISTS stream_auto_title (
    managed_stream_id bigint PRIMARY KEY,
    user_id bigint NOT NULL,
    enabled boolean NOT NULL DEFAULT false,
    instructions text COLLATE "C" NOT NULL DEFAULT '',
    every_minutes integer NOT NULL DEFAULT 10 CHECK (every_minutes BETWEEN 3 AND 120),
    last_run_at text COLLATE "C",
    updated_at text COLLATE "C" NOT NULL DEFAULT ov_now()
);

CREATE TABLE IF NOT EXISTS stream_title_history (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    user_id bigint NOT NULL,
    managed_stream_id bigint,
    stream_id bigint,
    title text COLLATE "C" NOT NULL,
    source text COLLATE "C" NOT NULL CHECK (source IN ('streamer', 'start', 'auto')),
    created_at text COLLATE "C" NOT NULL DEFAULT ov_now()
);
CREATE INDEX IF NOT EXISTS stream_title_history_user ON stream_title_history (user_id, id DESC);
CREATE INDEX IF NOT EXISTS stream_title_history_slot ON stream_title_history (managed_stream_id, id DESC);
