-- phase: migrate
-- The sessions of hidden slots deleted before this release stay hidden. Deleting a private or unlisted agent stream's
-- slot unlinked its sessions and took the agent row with it; until #1931, nothing remembered they had been hidden, so
-- they read as listed: on the lists, and their pictures by number for anyone. (An unlisted slot deleted before
-- migration 0079 left its sessions the same way.) db.deleteManagedStream now marks them kept_unlisted itself; this
-- marks the ones deleted before.
--
-- Nothing left on such a session says what its slot was. What is left is whether its start was told: Live writes a
-- stream_dataset_eligibility row (migration 0056) for every session whose live.stream.started it queues, and it never
-- tells the start of an unlisted slot's or a private or unlisted agent stream's session (server/events/stream-events.js
-- envelopeFor). Events has been on in production since 2026-10-11, so a session with no slot and no such row, started
-- while Live wrote them (between the first and the last session that has one), started hidden.
--
-- Hidden is the side this errs on. A session whose start event failed to queue reads hidden too; its streamer and
-- staff still see it. A session started before the first row (agent streams began 11-06, the rows 12-17) or made
-- hidden only after its start was told has nothing to go on and stays as it is. With no rows (events off) this marks nothing.
UPDATE streams s SET kept_unlisted = true
WHERE s.managed_stream_id IS NULL
  AND NOT s.kept_unlisted
  AND s.id >= (SELECT min(e.stream_id) FROM stream_dataset_eligibility e)
  AND s.id <= (SELECT max(e.stream_id) FROM stream_dataset_eligibility e)
  AND NOT EXISTS (SELECT 1 FROM stream_dataset_eligibility e WHERE e.stream_id = s.id);
