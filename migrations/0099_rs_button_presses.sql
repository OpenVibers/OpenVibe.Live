-- phase: expand
-- What a press on a RobotStreamer button does on the stream (server/integrations/rs-presses.js): the slot owner's
-- choice per command as JSON text { on, cooldown, commands: { <command>: { label, does, sound?, say? } } }. NULL is
-- off, as is anything that is not on: true. The row goes with the account already (robotstreamer_integrations.user_id).
-- Nullable, no default: the N-1 release neither reads nor writes it.
ALTER TABLE robotstreamer_integrations ADD COLUMN IF NOT EXISTS button_presses text COLLATE "C";
