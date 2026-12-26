# AI Viewer replay window

`window-1.json` is an owner-authorized, anonymized 20m27s window from one public
recording. All positions are integer milliseconds relative to the start of the
window. It has 69 transcript segments, six recorded vision descriptions, nine
human chat messages using fixture-only aliases, and two source-backed speech
anchors. The source recorded no audio events; `verified-empty` is not a failed
fetch or a synthetic track. No raw recording reference, account IDs, or wall
clock timestamps are retained. Every personal name in speech is replaced by
`[person]`. The annotated three-minute quiet window has no input events.

Use the same fixture and fixed planner against each exact checkout:

```sh
node scripts/ai-viewers-replay.js \
  --fixture test/fixtures/ai-viewers-replay/window-1.json \
  --root /path/to/exact-live-checkout
```

Run the command from the harness checkout. Compare the fixture fingerprint,
seed, and model stub across reports; the engine source fingerprint should
change when comparing different implementations. `engine_skipped_lines` counts
the planned lines the engine's own checks refused, by reason (a refused bot echo
shows there, not as a silent zero). A public capture normally
spans 14–16 minutes; an authorized, sanitized owner export can span up to 21
minutes. Missing input is rejected except when audio coverage is explicitly
verified empty.

This replay measures the real engine's scheduling and posting with one fixed
offline planner deliberately prone to repeating itself. It does not measure a
live model, production capture delay, or real costs. Grounding is lexical
against source annotations, not a quality judgment; this recording has two
speech anchors and no sound cues. The anchors are name-free phrases the
sanitized transcript still contains (a redacted name is never an anchor), and
the fixed planner answers each one once, with a line built from its anchor,
when that speech appears in the context the engine hands it. A moment that does
not fit the plan's line cap stays open for the next pass. A missed anchored reply is reported as
`null`, not zero latency. Test-only synthetic scenarios are never a baseline.
