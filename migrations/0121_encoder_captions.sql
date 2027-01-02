-- phase: expand
-- Captions for a stream from OBS or another encoder (server/ai/encoder-captions.js, behind LIVE_CAPTIONS=1): a slot's
-- switch, off to begin with. With it on, each final line of the stream's live transcript is shown to its viewers and
-- sent on to its restreams. Only the slot's owner reads it or changes it (server/web/serializers.js leaves it out).
ALTER TABLE managed_streams ADD COLUMN IF NOT EXISTS encoder_captions boolean NOT NULL DEFAULT false;
