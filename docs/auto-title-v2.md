# Event-driven auto title (D20, default off)

Auto title v2 is opt-in per creator slot and process. It replaces, not supplements, the old periodic generator for rollout-eligible owners only. `LIVE_AUTO_TITLE_V2=1` enables the capability; `LIVE_AUTO_TITLE=off` and restore drills disable v2. Existing v1 settings are not silently opted into v2. Once a creator saves effective v2 settings, the slot's old enabled bit is cleared: rollback cannot turn the legacy writer back on or undo a creator lock. Drain old workers before changing eligibility.

Approved producers call `noteSignal` after commit with a stable source ID, observation time, and bounded vetted semantic label (topic/scene/game/place). No transcript fragments, chat excerpts, media bytes, identifiers about participants, private locations or device diagnostics. The engine admits confirmed changes or independently corroborated observations. Keep undifferentiated signals, low-confidence labels, and post-End artifacts out of the pipeline until they have a genuine safe source. Pins do not enable new producer permissions.

A bounded timer wakes at the earliest persisted legal eligibility, including signals arriving during cooldown. A 10-second recovery tick re-reads the durable due time after missed notifications, reconnects, or process restarts. One in-process model batch can still delay later work; no timer promises more than its healthy capacity. Durable slot state serializes an AI claim and establishes a two-minute lower bound, across workers and restarts. Meaningful evidence should be picked up within the eight-minute freshness window under normal healthy load, rather than waiting eight minutes to initiate a run; quiet or unsupported evidence does not initiate a periodic AI call. A crash/ambiguous answer does not retry its consumed observation batch. It also does not advance the last accepted novelty; genuinely new committed evidence can try again after cooldown. A grounded published decision or explicit verified hold, not the start of a paid attempt, advances the fingerprint. Uncorroborated hints cannot occupy the ready batch. Oldest-ready work wins a bounded batch of 12. With overloaded/stalled services or paid completions this does not offer an unconditional eight-minute SLA; measure queue age/capacity before rollout. The durable random request key is forwarded for downstream protection once the separately reviewed bridge is composed. No run key contains capture or creator text. Sample retention is bounded by the eight-minute admission cutoff and batched cleanup. Measure signal commit to eligibility, eligibility to actual dispatch, model latency, and dispatch to atomic publish separately under representative multi-stream load before opening the flag. The two-minute limit is a minimum between admissions, not a wall-clock publication SLA.

The result can use one exact approved evidence label and harmless connectors, not new facts borrowed from style or seeds. Settings support auto/lock, seed title, keyword and instructions; a creator edit advances the write fence and excludes older signals. Newer slot/stream titles, a different latest live row, settings updates, or a locked slot supersede in-flight AI. The title write, reasoned history, and local Live timeline title entry are one transaction. A matching authorized chapter source can carry a proposed title in history; it does not edit a chapter, invent a canonical Media timeline event, or touch D17. The projection/approval path for proposed chapters is separate.

No player assets or media ingest changes. This slice does not prove live source coverage, AI provider latency/cost/privacy or capacity, cross-service chapter projection, or production behavior. Use the fake-clock and real disposable database tests to validate scheduling, candidate content and race safety without paid calls.

## Studio and SDK contract

- `GET /api/streams/managed/:id/title-suggestions?keyword=&limit=8` returns
  `{suggestions:[{title,why,source}]}`. The limit must be 6–10; fewer
  results are possible if there is not enough grounded creator evidence.
- `PUT /api/streams/managed/:id/auto-title` accepts
  `{enabled,mode,seed_title,keyword,instructions}`. The corresponding GET
  returns `{enabled,mode,seed_title,keyword,next_check_at,last_signal,history:[{title,source,at,reason}]}`.
  `next_check_at` is an estimate, not a duration to a published title.
- Settings and suggestions are private to the owner. A missing or invalid
  session is 401, insufficient scope is 403, and a missing or foreign slot
  is 404. Invalid input is 400. A v2 write to an upgraded but disabled Live
  instance is 409; a rate-limited suggestion request is 429 with
  `Retry-After`. Do not retry settings writes on older instances.
- Upgrade the whole fleet before enabling any v2 clients. A genuinely old
  instance ignores the v2 marker and can treat the same URL as a v1 write.
  Turn off newer clients and drain v2 workers before rolling back.
- The MCP tool handlers share the owner-scoped title service, but are not
  registered on a public server. A future host needs authenticated owner
  context, the stream grant, and the same approval and rollout checks.

## Pilot and rollback

1. Apply the additive migrations in the ordinary Live release, with the v2 flag
   off on the entire fleet. Upgrade and drain old workers before any pilot.
2. On every Live node use `LIVE_AUTO_TITLE_V2=1` and
   `LIVE_AUTO_TITLE_V2_OWNER_IDS=<numeric Live user ID>` for the pilot owner.
   IDs separated by commas allow more owners; invalid nonblank values allow
   nobody. This is the Live owner ID, not a handle or Network subject. Restart
   workers together when editing either setting. Nonpilot owners keep v1.
3. Enable v2 on an eligible slot through Studio/SDK. Monitor actual title
   quality and skip/refusal events before widening. Only remove the allowlist
   after reviewing the pilot and upgrading all clients. Disable new clients
   and drain v2 workers first if rolling back.
4. Check the owner's real sheet before and after enabling, saving nothing:
   `OV_CAPTURE_TOKEN=<the owner's session token> node scripts/auto-title-owner-capture.js --owner-id <id> [--slot <id>]`.
   It opens Studio at 390 and 1280 px, opens Your style, measures the sheet (44 px targets, no sideways scroll, no
   `null` text, the v2 controls) and writes pictures and `report.json` to a temporary folder. Every write is stopped
   in the browser, and suggested titles (an AI call) are skipped unless `--with-suggestions`. Only the owner's own
   account can pass. Any other account (QA) ends `not-owner`, which is neither a pass nor a fail.

The scheduled runner uses the same OpenVibe.AI chat workflow, model alias and
owner attribution as legacy Auto Title. Live adds no second account-level
AI budget. It atomically admits at most 30 logical attempts per Live stream
ID in a rolling hour, counting failures and refusals. A refusal skips the
current observation; another eligible signal can try after cooldown, never
an immediate retry loop. Existing AI routing is responsible for model
selection and provider-side metering. The limit counts Live calls into that
workflow, not internal provider attempts made by regular AI routing.

Measure signal commit to legal dispatch, model latency and final title write
separately; a scene observed just after a model call cannot both respect the
two-minute cooldown and publish within two minutes if inference takes time.
Verify the 8-minute healthy-load goal with realistic stream count and backlogs.
Then verify canonical broadcast/chapter projection separately once that runtime
is enabled. Local `stream_timeline_events` rows are not a cross-service delivery
receipt.
