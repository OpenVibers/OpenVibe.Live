-- phase: expand
-- As for Rundown, keep an opaque, stable count key per public item, not one per reader.
CREATE TABLE IF NOT EXISTS moment_view_refs (
    source_key text COLLATE "C" PRIMARY KEY,
    ref_key text COLLATE "C" NOT NULL UNIQUE
);
