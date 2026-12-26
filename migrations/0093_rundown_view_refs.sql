-- phase: expand
-- The Rundown's takes and episodes are counted in OpenVibe.Media's one view store under refs only Live hands out
-- (server/rundown/read.js viewRefsFor): live:take:<ref_key>, live:episode:<ref_key>. The key is random, made once per
-- item the first time it is counted and kept here, so it is never the item's number (Media answers a count for any ref
-- it is asked, so a ref must not be one a reader can make up from an id) and it outlives any secret's rotation: an
-- item keeps its ref, and Media its total, for good. item_id is the take's rundown_segments id or the episode's stream id.
CREATE TABLE IF NOT EXISTS rundown_view_refs (
    kind text COLLATE "C" NOT NULL CHECK (kind IN ('take', 'episode')),
    item_id bigint NOT NULL,
    ref_key text COLLATE "C" NOT NULL UNIQUE,
    created_at text COLLATE "C" DEFAULT ov_now(),
    PRIMARY KEY (kind, item_id)
);
