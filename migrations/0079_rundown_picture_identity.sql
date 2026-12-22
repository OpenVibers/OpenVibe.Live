-- phase: expand
-- The Rundown's episode pictures keep one identity per piece of AI work until it ends, and pay for it once (AI-ROUTE-02).
--
--   claim_token     the worker that claimed the row writes only while the row still carries its token: an owner's
--                   remake, a desk rewrite or a later claim clears or replaces it, so a stale result never lands on
--                   the newer row.
--   inflight_since  when the work under idem_key was first sent and not yet seen to end (a run still running, a poll
--                   or a timeout with no answer). While it is set the same key is asked again and the try is not
--                   counted; an owner's remake waits for it.
--   rundown_picture_charges
--                   what each piece of work cost, once per idempotency key, when it was paid: the month's cap counts
--                   these, so a paid picture whose storing failed, or a row later remade or deleted, still counts.
--                   No foreign key: the money stays counted after the stream is gone.
ALTER TABLE rundown_pictures ADD COLUMN claim_token text COLLATE "C";
ALTER TABLE rundown_pictures ADD COLUMN inflight_since text COLLATE "C";

CREATE TABLE IF NOT EXISTS rundown_picture_charges (
    idem_key    text COLLATE "C" PRIMARY KEY,
    stream_id   bigint NOT NULL,
    run_id      text COLLATE "C",
    cost_usd    double precision NOT NULL,
    charged_at  text COLLATE "C" NOT NULL DEFAULT ov_now()
);

CREATE INDEX IF NOT EXISTS idx_rundown_picture_charges_month ON rundown_picture_charges (charged_at);
CREATE INDEX IF NOT EXISTS idx_rundown_picture_charges_stream ON rundown_picture_charges (stream_id);
