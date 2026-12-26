-- phase: expand
-- The verifiable authorization record behind a sandbox worker check-in (item 32): every check-in appends
-- one row binding the worker, the person it works for, the service principal that attested, the isolation
-- it reported and the exact asset digests it reported (name -> sha256 of the bytes). The registry row
-- (0033) keeps only the latest word; these rows are the audit trail the S6 gate consumes, and a change of
-- assets is recorded (assets_changed, previous_assets) instead of silently overwriting the last word.
CREATE TABLE IF NOT EXISTS agent_sandbox_worker_checkins (
    id              text COLLATE "C" PRIMARY KEY,             -- sbwc_<ULID>
    worker_id       text COLLATE "C" NOT NULL,                -- agent_sandbox_workers.id (sbw_<ULID>)
    subject         text COLLATE "C" NOT NULL,                -- the person the worker works for (usr_…)
    service         text COLLATE "C" NOT NULL,                -- the worker's own service identity (svc:…)
    principal       text COLLATE "C" NOT NULL,                -- the Network principal whose token attested (claims.sub)
    isolation       jsonb,                                    -- the isolation reported at this check-in
    assets          jsonb NOT NULL,                           -- name -> sha256 hex of the approved bytes
    assets_changed  boolean NOT NULL DEFAULT false,           -- digests differ from the previous check-in
    previous_assets jsonb,                                    -- the digests this check-in replaced, when changed
    checked_at      bigint NOT NULL,
    created_at      bigint NOT NULL DEFAULT (extract(epoch from now()) * 1000)::bigint
);
CREATE INDEX IF NOT EXISTS agent_sandbox_worker_checkins_subject_time
    ON agent_sandbox_worker_checkins (subject, checked_at DESC);
