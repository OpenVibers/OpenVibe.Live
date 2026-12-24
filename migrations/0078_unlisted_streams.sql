-- phase: expand
-- Unlisted streams (the owner, 12-24: "a feature where a stream can be like unlisted … have it restream into robot
-- streamer, but we don't have to have this on our front page"). An unlisted slot streams, chats and restreams like any
-- other and anyone with its own address (/@name/slot) can watch; it is on no list, announced to nobody, and no AI looks
-- at it or listens to it. The switch is the slot's, so its past streams follow it. Read by db.getListedStreams and
-- db.listedSql (server/db/database.js).
ALTER TABLE managed_streams ADD COLUMN IF NOT EXISTS unlisted boolean NOT NULL DEFAULT false;
