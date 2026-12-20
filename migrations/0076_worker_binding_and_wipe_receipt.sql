-- phase: expand
-- Bind the sandbox registry to the exact check-in that last touched it (last_checkin_id): timestamp
-- equality breaks under same-millisecond or out-of-order commits, which left valid workers unready
-- and could select the wrong audit record. The wipe carries a one-use receipt id: the desk echoes
-- it back when its reset is done, and only an unconsumed, unsuperseded receipt stamps completion.
ALTER TABLE agent_sandbox_workers ADD COLUMN IF NOT EXISTS last_checkin_id text;
ALTER TABLE agent_streams ADD COLUMN IF NOT EXISTS plays_wipe_receipt text;
ALTER TABLE agent_streams ADD COLUMN IF NOT EXISTS plays_wipe_request_id text;
