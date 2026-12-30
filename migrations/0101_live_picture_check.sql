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

-- The switch, off: `off` looks at nothing, `count` only looks for free and counts what it would send, `on` sends and acts.
INSERT INTO site_settings (key, value, description, type) VALUES
    ('live_picture_check', 'off', 'Look at public live preview pictures: off, count (free look, counts only, changes nothing) or on', 'string'),
    ('live_picture_check_threshold', '0.35', 'Free-look score (0 to 1) above which a live picture goes to Vision''s review', 'number')
ON CONFLICT (key) DO NOTHING;
