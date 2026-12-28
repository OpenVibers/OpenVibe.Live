-- phase: expand
-- Why a transcript_flags row is in the moderators' queue (plan new 174, 2026-12-22). 'speech': a transcribed window whose
-- words read as a hard-floor line (migration 0043). 'summary': OpenVibe.AI's model refused to summarise the recording,
-- so Live holds back the overview it would have published instead (AI's fallback quotes the transcript) and staff
-- judge the recording. A summary row has no second: start_sec is -1, which no window has, so it never meets a window's
-- row under the unique (source, start_sec, rule) index. Older releases insert without the column and get 'speech'.
ALTER TABLE transcript_flags ADD COLUMN reason text COLLATE "C" NOT NULL DEFAULT 'speech' CHECK (reason IN ('speech', 'summary'));
