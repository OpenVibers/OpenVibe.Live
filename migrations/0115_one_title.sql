-- phase: expand
-- One title everywhere (server/openre/one-title.js): the person's own switch, off to begin with. While it is on, the
-- title and category they give a slot also go to their Twitch and Kick through OpenRestream, and Live's own Keep title
-- rests there. With a default, so the N-1 release neither reads nor writes it.
ALTER TABLE users ADD COLUMN IF NOT EXISTS one_title boolean NOT NULL DEFAULT false;
