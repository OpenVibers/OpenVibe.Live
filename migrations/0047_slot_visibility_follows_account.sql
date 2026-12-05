-- phase: expand
-- A new stream slot follows the account's recording visibility (the owner, 12-05: "change this globally for your
-- account … rather than just per stream slot"). NULL in a slot's default_vod_visibility / default_clip_visibility means
-- "the account's" (resolveStreamVodVisibility and resolveStreamClipVisibility already fall back to the channel); the
-- column default was 'public', which made every new slot ignore the account. Existing slots keep what they have until
-- the person saves the account default with "every slot follows it" (PUT /api/streams/channel apply_to_slots).
ALTER TABLE managed_streams ALTER COLUMN default_vod_visibility DROP DEFAULT;
ALTER TABLE managed_streams ALTER COLUMN default_clip_visibility DROP DEFAULT;
