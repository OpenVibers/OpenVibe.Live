-- phase: expand
-- The Rundown's background AI work in OpenVibe.AI's batch class (server/rundown/desk.js, RUNDOWN_TOPIC_BATCH=on).
-- A topic page rewrite is queued at OpenVibe.AI instead of waited for; this row keeps the pending run id, the exact
-- input it was sent and what the answer applies to, so a restart loses nothing and a later tick collects it once.
-- No credential is kept: the desk asks with Live's own service token each time.
CREATE TABLE IF NOT EXISTS rundown_ai_jobs (
    kind         text COLLATE "C" NOT NULL CHECK (kind IN ('topic')),
    item_id      bigint NOT NULL,                     -- rundown_topics.id for kind 'topic'
    run_id       text COLLATE "C" NOT NULL,           -- the OpenVibe.AI run the desk collects
    run_key      text COLLATE "C" NOT NULL,           -- the batch run's idempotency key; its one fallback adds ':fallback'
    input        jsonb NOT NULL,                      -- the exact workflow input, sent again by the fallback; '{}' once finished
    context      jsonb NOT NULL,                      -- what the answer applies to (the takes it covered); '{}' once finished
    -- 'cancelled': its takes were deleted (server/rundown/delete.js); input and context blanked, never applied or re-sent
    status       text COLLATE "C" NOT NULL CHECK (status IN ('pending', 'fallback', 'cancelled', 'done', 'failed')),
    attempts     integer NOT NULL DEFAULT 1,          -- the item's batch number: a new batch for it gets a new key
    deadline_at  bigint NOT NULL,                     -- ms: past this (and a grace), the batch falls back once
    created_at   bigint NOT NULL,
    updated_at   bigint NOT NULL,
    PRIMARY KEY (kind, item_id)
);
CREATE INDEX IF NOT EXISTS idx_rundown_ai_jobs_open ON rundown_ai_jobs (status, created_at);
