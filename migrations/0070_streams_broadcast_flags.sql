-- phase: expand
-- Broadcast identity, round 3: deliberate_end persists "the owner/staff ended this"
-- separately from end_reason (an End click after a transport drop must not leave the
-- transport's reason intact for the next start to inherit), and broadcast_announced_at
-- persists whether this stream's broadcast was already announced (an RTMP reconnect
-- re-announcing the same stream row must not toast/chat a second time).
ALTER TABLE streams ADD COLUMN IF NOT EXISTS deliberate_end smallint NOT NULL DEFAULT 0;
ALTER TABLE streams ADD COLUMN IF NOT EXISTS broadcast_announced_at text;
