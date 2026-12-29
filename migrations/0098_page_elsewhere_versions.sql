-- phase: expand
-- Your page on other sites (server/profiles-elsewhere): the five versions before the last changes of each field of a
-- page there (a RobotStreamer robot's name, description and button rows), so "Take back" survives a restart.
-- `page_ref` is the page on that site (account/robot), `value` what the field held (button rows as JSON text).
-- The rows are the person's: they go with the account (user_id ON DELETE CASCADE; server/auth/account-data.js finds
-- them by user_id for the export and the erase). The N-1 release neither reads nor writes the table.
CREATE TABLE IF NOT EXISTS page_elsewhere_versions (
    id BIGSERIAL PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    site TEXT NOT NULL,
    page_ref TEXT NOT NULL,
    field TEXT NOT NULL,
    value TEXT NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_page_elsewhere_versions_page ON page_elsewhere_versions (user_id, site, page_ref, field, id DESC);
