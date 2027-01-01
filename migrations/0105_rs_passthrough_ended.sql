-- phase: expand
-- When the last RobotStreamer passthrough of this slot ended (ms since 1970), until RobotStreamer shows the robot
-- offline (server/integrations/rs-signoff.js): RobotStreamer sometimes loses a sign-off, and a restart of Live in
-- between looks again for ends of the last 24 hours. Nullable, no default: the N-1 release neither reads nor writes it.
ALTER TABLE robotstreamer_integrations ADD COLUMN IF NOT EXISTS passthrough_ended_at bigint;
