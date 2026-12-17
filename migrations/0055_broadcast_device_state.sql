-- phase: expand
-- The last device class for a logical broadcast (Task AA device switch across studio sessions).
-- Keyed by the logical broadcast: the managed stream slot when the stream has one, else the stream id.
CREATE TABLE IF NOT EXISTS broadcast_device_state (
    broadcast_key text COLLATE "C" PRIMARY KEY,
    device text COLLATE "C" NOT NULL CHECK (device IN ('desktop', 'phone', 'tablet')),
    updated_at text COLLATE "C" DEFAULT ov_now()
);
