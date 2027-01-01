-- phase: expand
-- Everybody plays (the owner's plan of 2027-01-01, Further 2): a slot's switch, off to begin with. With it on, and the
-- server's LIVE_POLLS=1, the live controls offer "Ask everybody": one poll that OpenRestream counts from every chat and
-- from the buttons under the player (server/polls/routes.js). Live keeps no poll and no vote.
ALTER TABLE managed_streams ADD COLUMN IF NOT EXISTS everybody_plays boolean NOT NULL DEFAULT false;
