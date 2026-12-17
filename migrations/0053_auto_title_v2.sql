-- phase: expand
-- D20 state is additive; the legacy scheduler remains available while v2 is off.
ALTER TABLE stream_auto_title ADD COLUMN v2_enabled boolean NOT NULL DEFAULT false;
ALTER TABLE stream_auto_title ADD COLUMN v2_mode text NOT NULL DEFAULT 'auto' CHECK (v2_mode IN ('auto','lock'));
ALTER TABLE stream_auto_title ADD COLUMN v2_seed_title text NOT NULL DEFAULT '';
ALTER TABLE stream_auto_title ADD COLUMN v2_keyword text NOT NULL DEFAULT '';
ALTER TABLE stream_auto_title ADD COLUMN v2_version bigint NOT NULL DEFAULT 0;
ALTER TABLE stream_auto_title ADD COLUMN v2_manual_ms bigint NOT NULL DEFAULT 0;
ALTER TABLE stream_auto_title ADD COLUMN v2_last_run_ms bigint NOT NULL DEFAULT 0;
ALTER TABLE stream_auto_title ADD COLUMN v2_run_key text;
ALTER TABLE stream_auto_title ADD COLUMN v2_seen_stream_id bigint;
ALTER TABLE stream_auto_title ADD COLUMN v2_seen jsonb NOT NULL DEFAULT '{}';
ALTER TABLE stream_title_history ADD COLUMN reason text;
ALTER TABLE stream_title_history ADD COLUMN chapter_proposal_source text;

CREATE TABLE stream_auto_title_signal (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    stream_id bigint NOT NULL REFERENCES streams(id) ON DELETE CASCADE,
    kind text NOT NULL CHECK (kind IN ('frame','transcript','sound','chat','rundown','chapter')),
    source_id text NOT NULL,
    observed_ms bigint NOT NULL,
    category text NOT NULL CHECK (category IN ('topic','scene','game','place')),
    confidence text NOT NULL CHECK (confidence IN ('confirmed','detected')),
    fingerprint text NOT NULL,
    label text NOT NULL,
    consumed boolean NOT NULL DEFAULT false,
    UNIQUE (stream_id, kind, source_id)
);
CREATE INDEX stream_auto_title_pending_v2 ON stream_auto_title_signal (stream_id, observed_ms DESC, id DESC) WHERE NOT consumed;
CREATE INDEX stream_auto_title_signal_age_v2 ON stream_auto_title_signal (observed_ms, id);
CREATE INDEX stream_auto_title_corroboration_v2 ON stream_auto_title_signal (stream_id,category,fingerprint,kind,observed_ms) WHERE NOT consumed;
