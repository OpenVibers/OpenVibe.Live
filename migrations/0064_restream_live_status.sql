-- phase: expand
-- Whether a linked platform account can stream (12-18, the owner: YouTube answered 403 "The user is not
-- enabled for live streaming" after a good sign-in and the link was thrown away). 'not_enabled' keeps the
-- linked tokens and destination; NULL means no known blocker (enabled, or cleared by a successful retry).
ALTER TABLE platform_connections ADD COLUMN IF NOT EXISTS live_status text COLLATE "C";
