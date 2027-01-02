-- phase: expand
-- The move of people's restreams to OpenRestream (server/openre/move.js): what the check before the switch found for
-- each person, and the watch over their first streams there. 'differs' and 'back' keep the person on Live
-- (users.restream_by = 'live'); `differs` names the fields that differed (never a value), `back_reason` says in
-- numbers why the person went back by themselves. A new table: the N-1 release neither reads nor writes it.
CREATE TABLE IF NOT EXISTS restream_moves (
    user_id bigint PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
    state text COLLATE "C" NOT NULL CHECK (state IN ('differs', 'moved', 'watched', 'back')),
    differs text COLLATE "C",
    streams_watched bigint NOT NULL DEFAULT 0,
    back_reason text COLLATE "C",
    checked_at text COLLATE "C" DEFAULT ov_now(),
    updated_at text COLLATE "C" DEFAULT ov_now()
);
