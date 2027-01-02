-- phase: expand
-- Raid (server/raid/routes.js, LIVE_RAID): who may bring their viewers to this channel. 'everyone' (the default, as
-- before), 'follows' (only people the channel follows) or 'nobody'. Set in Go live, Details; never shown to others
-- (server/web/serializers.js publicChannel leaves it out).
ALTER TABLE channels ADD COLUMN IF NOT EXISTS raids_from text COLLATE "C" NOT NULL DEFAULT 'everyone'
    CHECK (raids_from IN ('everyone', 'follows', 'nobody'));
