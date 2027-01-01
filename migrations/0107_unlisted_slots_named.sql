-- phase: migrate
-- Every unlisted slot has a name. Since #1888 the save that makes a slot unlisted names it in the same statement
-- (db.updateManagedStream), but a slot made unlisted before that release, and not saved since, still has none, and its
-- number (which counts up: anyone can guess it) opened it, its stream reads and its picture. This names those slots
-- as the save would: 'u' and 24 random letters and digits (96 bits, no 0 or 1), so the number opens no unlisted slot
-- to anyone but its streamer and staff (server/streaming/stream-gate.js, db.unlistedSlotOpens). The streamer finds the
-- new address in the studio; a link by the number stops opening it, as it would have on their next save.
UPDATE managed_streams
SET slug = 'u' || translate(left(replace(gen_random_uuid()::text, '-', ''), 12) || left(replace(gen_random_uuid()::text, '-', ''), 12), '01', 'gh'),
    updated_at = ov_now()
WHERE unlisted AND COALESCE(btrim(slug), '') = '';
