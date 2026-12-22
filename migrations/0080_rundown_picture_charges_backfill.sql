-- phase: migrate
-- The pictures paid for before the charges ledger (0079) count against the cap as before: one charge per row that
-- carries a cost, dated when it was done.
INSERT INTO rundown_picture_charges (idem_key, stream_id, run_id, cost_usd, charged_at)
SELECT 'legacy:' || stream_id, stream_id, NULL, cost_usd, COALESCE(done_at, updated_at, ov_now())
FROM rundown_pictures
WHERE cost_usd > 0
ON CONFLICT (idem_key) DO NOTHING;

-- A done row's key belongs to work that is over (its art stored, or its art ask ended): an art upgrade asks with a new
-- key, never a replay of the old one. A pending row keeps its key: its work may be paid and not yet stored.
UPDATE rundown_pictures SET idem_key = NULL WHERE status = 'done' AND idem_key IS NOT NULL;
