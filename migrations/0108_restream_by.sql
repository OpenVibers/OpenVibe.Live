-- phase: expand
-- Who sends a person's restreams (server/openre/restream-by.js): NULL follows LIVE_RESTREAM_BY, 'openre' is a person
-- on OpenRestream's one feed while the switch is 'person', 'live' keeps a person on Live's own restreaming when the
-- switch is 'openre'. Nullable, no default: the N-1 release neither reads nor writes it.
ALTER TABLE users ADD COLUMN IF NOT EXISTS restream_by text CHECK (restream_by IN ('live', 'openre'));
