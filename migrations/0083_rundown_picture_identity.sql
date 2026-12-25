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
--                   Live's own cap has no other authority (OpenVibe.AI binds max_cost_usd only to a Balance hold, and
--                   a Live service run has no payer), so every ask is booked here before it is sent, under one lock:
--     basis         'open'        sent, its outcome not known yet: counted at ceiling_usd; one at a time under a cap
--                   'measured'    its outcome known, cost_usd is what OpenVibe.AI reported (0 for an ask it refused
--                                 or failed without a charge)
--                   'unmeasured'  ended or given up on with no reported cost: counted at its ceiling for good
--     ceiling_usd   what was left of the cap when it was sent (its max_cost_usd; replays send the same)
ALTER TABLE rundown_pictures ADD COLUMN claim_token text COLLATE "C";
ALTER TABLE rundown_pictures ADD COLUMN inflight_since text COLLATE "C";

CREATE TABLE IF NOT EXISTS rundown_picture_charges (
    idem_key    text COLLATE "C" PRIMARY KEY,
    stream_id   bigint NOT NULL,
    run_id      text COLLATE "C",
    cost_usd    double precision NOT NULL,
    ceiling_usd double precision,
    basis       text COLLATE "C" NOT NULL DEFAULT 'measured' CHECK (basis IN ('open', 'measured', 'unmeasured')),
    charged_at  text COLLATE "C" NOT NULL DEFAULT ov_now()
);

CREATE INDEX IF NOT EXISTS idx_rundown_picture_charges_month ON rundown_picture_charges (charged_at);
CREATE INDEX IF NOT EXISTS idx_rundown_picture_charges_stream ON rundown_picture_charges (stream_id);
CREATE INDEX IF NOT EXISTS idx_rundown_picture_charges_open ON rundown_picture_charges (basis) WHERE basis = 'open';
