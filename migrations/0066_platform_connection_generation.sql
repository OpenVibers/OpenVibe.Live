-- phase: expand
-- Generation for platform links (12-18): relinking (especially to another channel) increments it, so an in-flight
-- token refresh on the reused connection row cannot overwrite the new channel's credentials or hand back old tokens.
ALTER TABLE platform_connections ADD COLUMN IF NOT EXISTS generation bigint NOT NULL DEFAULT 1;
