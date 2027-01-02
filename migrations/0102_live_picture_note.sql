-- phase: expand
-- The streamer's private note (server/ai/live-picture-note.js): Vision sorted a preview picture of their public stream
-- as fine but showing nudity, and the stream has no 18+ mark. picture_note is null (no note), 'open' (shown to the
-- owner), 'marked' (they set 18+ with one press) or 'fine' (they said it is fine; staff see that beside the review).
-- picture_note_review is Vision's review id the note came from, picture_note_at when it was opened or answered
-- (ov_now()). Once per stream: a note is only opened while picture_note is null. Nullable, no default: the N-1 release
-- neither reads nor writes them.
ALTER TABLE streams ADD COLUMN IF NOT EXISTS picture_note text COLLATE "C";
ALTER TABLE streams ADD COLUMN IF NOT EXISTS picture_note_review text COLLATE "C";
ALTER TABLE streams ADD COLUMN IF NOT EXISTS picture_note_at text COLLATE "C";
