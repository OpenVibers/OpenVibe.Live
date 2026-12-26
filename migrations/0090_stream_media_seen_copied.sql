-- phase: expand
-- Which streams.media_seen_at values are migration 0058's copy of started_at, not a first-media stamp.
-- 0058 filled every row that existed then with its start time ("not known, treated as a stream"); since then only
-- the ingest writes the column (noteStreamMedia), so a later row's stamp is evidence that media arrived, even in the
-- same second as its start (an RTMP publish stamps both at once). The chat archive (server/chat/live-context-routes.js)
-- needs that evidence and must not take the copy for it. Decided once, here, from 0058's ledger time: a row made at or
-- before it whose stamp equals its start is the copy. Unknown (no ledger row, no readable created_at) counts as the copy.
ALTER TABLE streams ADD COLUMN IF NOT EXISTS media_seen_copied boolean NOT NULL DEFAULT false;
UPDATE streams s SET media_seen_copied = true
    WHERE s.media_seen_copied = false AND s.media_seen_at IS NOT NULL AND s.media_seen_at = s.started_at
      AND COALESCE(ov_ts(s.created_at) <= (SELECT m.applied_at AT TIME ZONE 'UTC' FROM ov_migrations m WHERE m.id = '0058'), true);
