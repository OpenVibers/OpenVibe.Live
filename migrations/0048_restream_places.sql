-- phase: expand
-- Restream places by the order people first restream (the owner's decision of 2026-12-07: two places free, more for $5
-- a month; the first 10 restream to every destination free, the next 100 get 5, the next 500 get 3, then 2; "nobody
-- who uses it today loses anything for three months"). One row a person, written the first time they add a
-- destination (server/streaming/restream-places.js), and here for everyone who restreams today, in the order of their
-- first destination, with the destinations they have now kept until 2027-03-08.
--   rank         1 for the first person to restream, 2 for the next…
--   places       the free places the rank gives: 0 means every destination (Live's cap, 10 a slot)
--   grace_count  the destinations a slot had on launch day, kept until grace_until
CREATE TABLE IF NOT EXISTS restream_places (
    user_id bigint PRIMARY KEY,
    rank bigint NOT NULL UNIQUE,
    places bigint NOT NULL CHECK (places >= 0),
    grace_count bigint NOT NULL DEFAULT 0,
    grace_until text COLLATE "C",
    granted_at text COLLATE "C" NOT NULL DEFAULT ov_now()
);

INSERT INTO restream_places (user_id, rank, places, grace_count, grace_until)
SELECT f.user_id, f.rank,
       CASE WHEN f.rank <= 10 THEN 0 WHEN f.rank <= 110 THEN 5 WHEN f.rank <= 610 THEN 3 ELSE 2 END,
       COALESCE(m.most, 0), '2027-03-08T00:00:00.000Z'
FROM (
    SELECT user_id, row_number() OVER (ORDER BY min(created_at), user_id) AS rank
    FROM restream_destinations GROUP BY user_id
) f
LEFT JOIN (
    SELECT user_id, max(n) AS most FROM (
        SELECT user_id, count(*) AS n FROM restream_destinations GROUP BY user_id, COALESCE(managed_stream_id, -1)
    ) per_slot GROUP BY user_id
) m ON m.user_id = f.user_id
ON CONFLICT (user_id) DO NOTHING;
