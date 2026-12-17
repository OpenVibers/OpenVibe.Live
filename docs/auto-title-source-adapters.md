# Auto Title V2 evidence: Live wiring and limits

These hooks are inert unless `LIVE_AUTO_TITLE_V2=1` (and the existing
`LIVE_AUTO_TITLE=off` stop is not set). Sources never opt a creator in. The
title engine owns owner/config fences, debounce, proposal/application decisions,
and the committed title-history plus timeline write. These adapters don't change
titles, start captures, call an extra AI model, or publish Events.

| Source | Existing authority used | Admission |
| --- | --- | --- |
| Frame | The live memory job's freshly captured and analyzed frame, after the `stream_memories` insert succeeds | Original UTC capture observation, actual inserted memory ID, exact allowlisted semantic vision tag, and existing explicit/private-detail checks on the vision result. Never a stale thumbnail fallback, combined transcript, VOD backfill, or a duplicate insert. |
| Sound | The live audio timeline job's classifier output, after the `stream_timeline_events` transaction commits | Actual sound-row ID, the live capture segment's observed end time, existing sound caption taxonomy with a conservative confidence floor and a narrow harmless subset. Ignore speech, uncertain labels, ended-spool tail, and a missing clock. |
| Rundown | The desk's committed live segment and its real underlying speech-timeline anchor | Exact known topic only; require a verified owner's explicit public share, live/non-explicit/non-opted-out stream, visible segment/topic, and no linked recording pending fresh canonical audience authority. No whole title, quotes, take, speakers, or recap. |
| Transcript | Raw speech rows exist; no trusted safe topic payload on that write path | No independent signal. A speech row, transcript hash or narration from a TV/game is not independent topical corroboration. The eligible Rundown desk result already covers the derivative. |
| Chat | Chat owns message/insight persistence | No Live producer for a committed, sanitized, stream-scoped Chat semantic change. Don't reuse raw chat or cached channel insights as live title evidence. |
| Chapter | The existing episode chapters are a finalized after-show/VOD output | No authoritative observed live chapter producer yet. Do not promote a Rundown segment, timestamp bookmark, or after-show chapter into that role. A future authenticated committed canonical chapter may supply proposal evidence to the engine; it must never silently rename the chapter. |

A best-effort source callback starts after the outermost database commit; it
does not join rolled-back work or slow capture on sink failure. Row IDs scope
deduplication, labels determine the semantic fingerprint, and timestamps
describe the available Live observation, not a new Media UTC calibration.
Older than eight minutes or future-skewed observations are ignored instead of
recomputed from the write clock. Current sources do not fill gaps left by D17.

The D20 engine is the only writer for an accepted V2 auto-title event: a
`kind: title` Live timeline row and title history belong in the same successful
title transaction. No new cross-service event name or duplicate timeline writer
is introduced here. An authorized channel or an existing presentation layer
must still enforce its normal access policy when reading the timeline.
