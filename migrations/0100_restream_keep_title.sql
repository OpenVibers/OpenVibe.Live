-- phase: expand
-- Title kept on Twitch, YouTube and Kick (12-28): a destination linked to an account can carry the title the streamer
-- saves on OpenVibe.Live to that site (server/profiles-elsewhere). Off to begin with; page_error is what that site
-- answered the last time it was sent one, null when it took it.
ALTER TABLE restream_destinations ADD COLUMN IF NOT EXISTS keep_title bigint NOT NULL DEFAULT 0;
ALTER TABLE restream_destinations ADD COLUMN IF NOT EXISTS page_error text COLLATE "C";
