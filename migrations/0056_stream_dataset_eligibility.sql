-- phase: expand
-- Producer-verified public-dataset eligibility for one ended stream session (OpenVibe.Report public dataset).
-- Written when Live queues live.stream.started; flipped permanently false if an agent session's visibility becomes
-- non-public during the live session. A missing row is unknown and never affirmative at End.
CREATE TABLE IF NOT EXISTS stream_dataset_eligibility (
    stream_id             bigint PRIMARY KEY REFERENCES streams(id) ON DELETE CASCADE,
    eligible_at_start     boolean NOT NULL,
    public_whole_session  boolean NOT NULL,
    recorded_at           timestamptz NOT NULL DEFAULT now()
);
