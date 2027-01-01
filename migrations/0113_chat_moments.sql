-- phase: expand
-- Moments from all chats (the owner's plan of 2027-01-01, idea 8): a slot's switch, off to begin with. With it on, and
-- the server's LIVE_CHAT_MOMENTS=1, the automatic clipper also cuts when two or more chats (OpenVibe, Twitch, Kick,
-- YouTube …) jump within the same 20 seconds (server/ai/chat-moments.js), under the same caps and guards as any clip.
ALTER TABLE managed_streams ADD COLUMN IF NOT EXISTS chat_moments boolean NOT NULL DEFAULT false;
