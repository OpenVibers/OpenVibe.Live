-- phase: expand
-- Wipe is a request until the desk confirms the reset (Live#1646 review): plays_wiped_at now stamps
-- only the desk-confirmed completion; the request itself is plays_wipe_requested_at, echoed back by the
-- desk in its queue report. The sandboxed worker's check-in record may carry no asset digests (the
-- shipped Codes worker reports none) and binds to its registry row by foreign key, so an orphan
-- authorization record can never be written against a worker the registry does not hold.
ALTER TABLE agent_streams ADD COLUMN IF NOT EXISTS plays_wipe_requested_at timestamptz;
ALTER TABLE agent_sandbox_worker_checkins ALTER COLUMN assets DROP NOT NULL;
ALTER TABLE agent_sandbox_worker_checkins
    ADD CONSTRAINT agent_sandbox_worker_checkins_worker_fk
    FOREIGN KEY (worker_id) REFERENCES agent_sandbox_workers(id) ON DELETE CASCADE NOT VALID;
