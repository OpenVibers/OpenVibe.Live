-- phase: expand
-- channel_ai_config.vision_enabled is the legacy "look at the screen" switch. Its default of 0 made a row that never
-- chose look exactly like one whose owner switched seeing off, so a stored 0 must stay Off (12-21). From now on a row
-- that never sets it holds NULL, which means "no choice": the AI viewers' seeing default (settings.js) applies to it.
-- Rows that already exist keep their value. Code before this change reads NULL the same way it read a missing row.
ALTER TABLE channel_ai_config ALTER COLUMN vision_enabled DROP DEFAULT;
