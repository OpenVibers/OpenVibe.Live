-- phase: expand
-- Who came from where (the owner's plan of 2027-01-01, "which platform, title and hour brought people"). A slot's
-- switch, off to begin with, keeps once a minute while it is live how many watch on each place: OpenVibe (people,
-- never AI viewers) and each platform it restreams to, as that platform counts them (server/analytics/where-from.js).
-- A place that gives no number is kept as null, never a guess. Counts only: nothing about a single person.
ALTER TABLE managed_streams ADD COLUMN IF NOT EXISTS where_from boolean NOT NULL DEFAULT false;
CREATE TABLE IF NOT EXISTS stream_where_minutes (
    stream_id bigint NOT NULL REFERENCES streams(id) ON DELETE CASCADE,
    minute text COLLATE "C" NOT NULL,
    title text COLLATE "C",
    category text COLLATE "C",
    counts jsonb NOT NULL DEFAULT '{}'::jsonb,
    PRIMARY KEY (stream_id, minute)
);
CREATE INDEX IF NOT EXISTS idx_stream_where_minutes_minute ON stream_where_minutes(minute);
