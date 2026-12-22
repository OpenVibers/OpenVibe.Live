-- phase: expand
-- Recover the result of an editor request whose tab closed before Live replied.
CREATE TABLE clip_edit_receipts (
    operation uuid NOT NULL,
    actor_id bigint NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    clip_id bigint NOT NULL,
    status integer,
    job_id text,
    created_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (actor_id, clip_id, operation)
);
CREATE INDEX clip_edit_receipts_age ON clip_edit_receipts(created_at);
