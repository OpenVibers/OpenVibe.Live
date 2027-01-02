-- phase: expand
-- Live pictures are looked at too (12-30, server/ai/live-picture-check.js): a public stream's preview picture that
-- OpenVibe.Vision sorts as sex_acts or minor_sexual is no longer shown to the public (the card shows no picture), and
-- the stream itself runs on. preview_hold is that category, null for every stream that is shown as today. Nullable, no
-- default: the N-1 release neither reads nor writes it.
ALTER TABLE streams ADD COLUMN IF NOT EXISTS preview_hold text COLLATE "C";

-- The owner's numbers, one row a UTC day: pictures looked at, above the threshold, sent to Vision, Vision's answers by
-- category (nudity = fine but showing nudity on a stream without the 18+ mark), lookups that had no answer, and what
-- Vision's reviews cost. Counts only: no picture, stream or person is named here.
CREATE TABLE IF NOT EXISTS live_picture_check_days (
    day          text COLLATE "C" PRIMARY KEY,
    looked       bigint NOT NULL DEFAULT 0,
    flagged      bigint NOT NULL DEFAULT 0,
    sent         bigint NOT NULL DEFAULT 0,
    fine         bigint NOT NULL DEFAULT 0,
    nudity       bigint NOT NULL DEFAULT 0,
    sex_acts     bigint NOT NULL DEFAULT 0,
    minor_sexual bigint NOT NULL DEFAULT 0,
    unavailable  bigint NOT NULL DEFAULT 0,
    cost_usd     double precision NOT NULL DEFAULT 0
);

-- The switch, off: `off` looks at nothing, `count` lets Vision look for free and only counts, `on` sends and acts.
-- Its text says in two lines what the owner does to start it (Vision's first look, OpenVibe.Vision #504; no new grant:
-- Live already holds vision.image.review). Vision owns the threshold, the ten-minute rule and the daily caps.
INSERT INTO site_settings (key, value, description, type) VALUES
    ('live_picture_check', 'off', 'Look at public live preview pictures: off, count (Vision looks for free, Live only counts) or on.
To start: on OpenVibe.Vision set VISION_FIRST_LOOK=1 (and VISION_CLIP_VIA_AI=1 where CLIP runs through OpenVibe.AI), then set this to count, then on.', 'string')
ON CONFLICT (key) DO NOTHING;
