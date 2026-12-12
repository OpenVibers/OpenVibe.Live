-- phase: expand
-- What each stream slot shows of OpenVibe.Bot (12-12, Maticus: "the robot or game per stream is important. as is i can't
-- run two robots"): NULL follows the channel's robot (channels.bot_robot_id, as before); {"robot_id": null} shows none on
-- this slot; {"robot_id": "rob_…"} shows that robot. Only added: the previous release reads nothing of it.
ALTER TABLE managed_streams ADD COLUMN bot_attach jsonb;
