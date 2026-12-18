-- phase: expand
-- Whether a stream ever sent picture or sound (12-17, the X8 audit: 15 of the 140 streams of 12-10..17 were rows
-- made by a "Go live" press whose camera or screen never produced, and each read "Not recorded" on the home like a
-- lost recording). streams.media_seen_at is when the first media reached Live's ingest (the SFU, the RTMP publisher,
-- the JSMPEG relay or a mirrored OpenRestream session); NULL means nothing ever arrived.
-- Rows from before this column do not say, so they keep the old reading: started_at (not known, treated as a stream).
ALTER TABLE streams ADD COLUMN IF NOT EXISTS media_seen_at text COLLATE "C";   -- ov_now(), like started_at
UPDATE streams SET media_seen_at = started_at WHERE media_seen_at IS NULL AND started_at IS NOT NULL;
