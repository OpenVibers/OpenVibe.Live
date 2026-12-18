-- phase: expand
-- Track which takes were covered by a topic's latest summary prompt (included = true) and which older ones were
-- intentionally skipped because the prompt is bounded to 30 newest takes (included = false). The summary watermark
-- counts only what was actually sent; a topic is due again only when 2+ live takes have no coverage row.
CREATE TABLE IF NOT EXISTS rundown_topic_summary_takes (
    topic_id bigint NOT NULL REFERENCES rundown_topics(id) ON DELETE CASCADE,
    take_id  bigint NOT NULL REFERENCES rundown_segments(id) ON DELETE CASCADE,
    included boolean NOT NULL DEFAULT true,
    PRIMARY KEY (topic_id, take_id)
);
CREATE INDEX IF NOT EXISTS idx_rundown_topic_summary_takes_topic ON rundown_topic_summary_takes (topic_id);
