-- phase: expand
-- The Restream tab on OpenRestream (server/openre/destinations.js): a person whose restreams go through OpenRestream
-- keeps their destinations there, and Live's pages and API still name each one by a number. This is that number, and
-- what is Live's own about a destination, not OpenRestream's: the chat relay switch and channel, keep the title (and
-- why it could not), PowerChat's two switches and the linked account. The id is the one of the Live row the
-- destination was moved from, or a new one from restream_destinations' own sequence, so no number means two things.
-- A new table: the N-1 release neither reads nor writes it.
CREATE TABLE IF NOT EXISTS openre_destination_refs (
    id bigint PRIMARY KEY,
    openre_id text COLLATE "C" NOT NULL UNIQUE,
    user_id bigint NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    managed_stream_id bigint REFERENCES managed_streams(id) ON DELETE CASCADE,
    channel_url text COLLATE "C",
    chat_relay bigint NOT NULL DEFAULT 0,
    keep_title bigint NOT NULL DEFAULT 0,
    page_error text COLLATE "C",
    powerchat_relay bigint NOT NULL DEFAULT 1,
    powerchat_count_views bigint NOT NULL DEFAULT 1,
    connection_id bigint REFERENCES platform_connections(id) ON DELETE SET NULL,
    created_at text COLLATE "C" DEFAULT ov_now()
);
CREATE INDEX IF NOT EXISTS idx_openre_destination_refs_user ON openre_destination_refs(user_id);
