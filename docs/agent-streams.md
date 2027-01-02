# Agent streams

An agent stream is an AI agent's screen on OpenVibe.Live: the desk on the person's machine publishes it with WHIP, Live
relays it with mediasoup, and a viewer watches it on the person's channel, in a task page or in the Dock. This page is the
S1 API (the Agent Streams design, 2026-11-06): the resource, the tickets, the curtain and the embed. There is no chat on
an agent stream in S1.

```
POST /api/streams/agent                    create it; answers the stream and its publish ticket
POST /whip/agent/<ags_id>                  the desk publishes with the ticket (WHIP)
GET  /api/streams/agent/<ags_id>           the stream (the view rule decides who may read it)
POST /whep/agent/<ags_id>                  a player that is not ours: its offer in, an SDP answer out
GET  /embed/agent/<ags_id>?vt=wvt_…        the player, for a task page or the Dock
```

## The stream

`live.agent-stream@1` is a `managed_streams` row of kind `agent` with a public id `ags_<ULID>`. It never has a stream key
and it never takes one of the person's normal stream slots: a person may have one agent stream live at a time (the Live
owner, five), and any number of offline ones — the cards stay with the last frame and the worked time.

| Field | What it is |
|---|---|
| `owner`, `channel` | the person (`usr_…`) and their Live channel |
| `task` | `{ source: codes\|actor\|desk\|node, ref, title, url? }` — what the agent is doing, and where |
| `visibility` | `private` (the owner and the people it is shared with), `unlisted` (anyone with the link), `public` |
| `mode` | `watch` in S1 (the field exists for narrated, co-pilot and chat plays) |
| `state` | `idle`, `live` or `ended` |
| `curtain` | `{ up, since? }` — the desk's privacy screen |
| `label` | always `AI agent` |

`POST /api/streams/agent` answers `201 { stream, publish: { whip_url, ticket, expires_at } }`. The ticket is shown once;
Live keeps only its SHA-256. The caller is the person's own session, or a first-party service token for audience
`openvibe.live` that holds `live.agent_stream.publish` and names the person (the token's `sub`, or `X-OV-Subject` when a
`svc:`/`node:` principal acts for them). Never a developer app, never another person's stream.

## The publish ticket

```
POST   /api/streams/agent/<ags_id>/ticket      a new ticket (the desk renews at three hours)
DELETE /api/streams/agent/<ags_id>/ticket      revoke it: the kill switch, the WHIP session ends at once
POST   /whip/agent/<ags_id>                    Authorization: Bearer wpt_…
```

A ticket lives four hours. A `wpt_` that does not verify, has expired, was revoked or names another stream answers `401
invalid_ticket`; a second WHIP session while one is up answers `409 already_publishing`; a person already at their live
limit answers `409 live.agent_stream_limit`. A ticket is bound to one session when the WHIP offer is accepted, and the
`Location` it answers with is `/whip/agent/<ags_id>/<resource>`.

## What the desk reads and sends

```
GET  /api/streams/agent/<ags_id>/state    { viewers, encode, curtain, ends_at }   every 10 s, with the ticket
PUT  /api/streams/agent/<ags_id>/frame    JPEG or WebP, at most 200 KB, with the ticket
POST /api/streams/agent/<ags_id>/curtain  { up, reason }
POST /api/streams/agent/<ags_id>/end
```

`encode` is true while anyone watches or the stream is public. While it is false the desk stops encoding and sends a
snapshot every five seconds; that frame is the card's picture and the task page's still. `ends_at` is the current
ticket's expiry — a stream whose ticket expires with no renewal ends.

## Watching

Live's own player joins `/ws/broadcast` as usual, and a private or unlisted stream carries a **view ticket**
(`?vt=wvt_…`). A third-party player (Node's latency probe, a WHEP-compatible player) uses the WHEP endpoint below.

```
POST /api/streams/agent/<ags_id>/view-ticket        { k? , renew? }
```

The owner's session gets one. So does a person the sharing system allows (`openvibe-sdk/share`, service `live`, kind
`agent-stream`) — the same sheet as everywhere else on the network. For an unlisted stream the secret is the link:
`/@person/agents/<ags_id>?k=<22 chars>`, stored hashed, and `POST /api/streams/agent/<ags_id>/rotate-link` closes the old
links. A view ticket lives ten minutes and renews itself while the page is open, at most four hours from the first mint
(renewing with `renew=` or reading the stream with `?vt=` continues the same chain).

Rotating the link or changing the visibility stops every invited viewer's ticket at once (a link or share ticket: renewing it
answers `403`, reading with it `404`, a WHEP offer `401`, the socket `4003`). The owner's tickets, their page's and the
embed's they minted, keep renewing.

Taking a person off the share on the Share sheet stops that person's tickets once the change is answered
(`tickets.expireEndedShares`, from `shareRouterFor` in `server/index.js`); the others on the share keep theirs. A share
ticket is minted, first or renewed, only while the sharing system still lets its person in, so a share that ran out by
its own date stops at the next renewal (ten minutes at most).

The viewers already watching go with the change too (`server/agent-streams/viewers.js`). Each viewer socket and WHEP
session notes how it came in: as the owner, with a link or share ticket, or to a public stream. A rotated link or a
changed visibility closes every one but the owner's (the socket with `4003`, a WHEP session by closing its transport),
unless the stream is public now. A share taken back closes the viewers it let that person in with, also once their
ticket ran out. A join that was checked just before such a change and arrives just after it is refused, and the player
asks again. A WHEP session from before this change has no note and counts as let in by the link, also when a share is taken back.
A share taken back closes its viewers even when the tickets cannot be read or expired then, and at the socket and a
WHEP offer a share's ticket counts only while the share still lets its person in, so a ticket left running lets nobody
back. A switch to private asks again once the Share sheet's audience is saved: a viewer let in while it still said
"everyone" goes then.

A narrower audience chosen on the Share sheet narrows the stream too (`service.followShareAudience`): Only me or Specific
people makes an unlisted or public stream private, and Anyone with the link makes a public one unlisted. It is the
same change as the owner's own switch, so the old link stops opening it and every invited viewer's ticket stops at once;
the sheet keeps the audience it was given. A wider audience on the sheet never widens the stream. The narrowing is made
in the sheet's own transaction (the sharing system's `onAudienceChange` hook, on the stream's locked row): when the sheet
answers `200` the stream is already narrowed, and when the narrowing cannot be made the sheet's write is refused and
neither changes, so saving again is the retry. Saving the sheet's audience again unchanged checks the stream too, just
before the save, in a transaction of its own (the sharing system asks Network for the sheet's people outside any
transaction): a stream left wider than its sheet (by an older release, or a sheet narrowed before it followed) comes
down to it, and a stream that already matches, or is narrower, is left as it is. When that check fails the save is
refused and nothing moves.
The viewers already watching a stream the sheet narrowed are closed once the sheet's write commits, and the share's
viewers are asked again after its answer. A write that rolls back closes nobody, also when the stream's row could not
be read back after it.

Without a ticket a private stream's page answers `404` and the socket refuses the join (`4003 View ticket required`).
There is no other way in.

## WHEP (a player that is not ours)

```
POST   /whep/agent/<ags_id>                Authorization: Bearer wvt_…   (a public stream needs none)
DELETE /whep/agent/<ags_id>/<resource>     the viewer leaves; the stream keeps going
```

The offer goes in, an SDP answer comes out — the same shape as the WHIP side, `sendonly` from Live. The server
consumes the stream's audio and video for that viewer with the codecs the offer named, and its ICE/DTLS setup mirrors
`/whip` (Live is ice-lite and answers `setup:passive`). A private or unlisted stream needs a view ticket; a stream that
is not publishing answers `409 not_live`; an offer with no codec Live can send answers `406 no_compatible_codecs`.
CORS is the WHIP endpoint's (every origin, because the player is usually on someone else's page). The consumer is an
ordinary room consumer, so the curtain pauses it like any other viewer's, and a WHEP viewer counts as a viewer: the desk
keeps encoding while one is connected.

**Production check, 2026-11-06:** OpenVibe Link v0.41.0's `stream --probe` published a private agent stream from an
Xvfb display; a WHEP viewer watched for 60 s and measured **p50 148.5 ms, p95 168.5 ms, max 186 ms** (597 QR frames),
inside S1's p95-under-1000 ms pass line. The curtain was raised and lowered once: the embed showed "Private screen"
and cleared it. The stream was then ended and its publish ticket revoked — both answered 200, and the old ticket
answered 401.

## The curtain

The desk blanks its own picture before this runs; Live is the second, independent enforcement. While the curtain is up,
every viewer's media consumer of that stream is paused — a desk that failed to blank still shows nothing — and every
player is told to show "Private screen". The reason (`password_field`, `secret_file`, `env_print`, `manual`, `site`,
`detector`) is kept for the owner and never reaches a viewer. The curtain comes down only from the desk, after its
detectors report clear for two seconds, or from the owner's own button.

## The pages

- **The owner's page:** `/@person/agents/<ags_id>` — the player with the `AI agent` label on it, one status line
  (Live · N watching · worked X min, or Waiting for the desk, or Ended), the task and its link, the visibility switch
  (Private, Unlisted, or Public — a public stream appears on the channel's Agents tab and in the Agents live row), the
  Share sheet, Reset link (the old links stop working), Curtain now (Lift the curtain while it is up) and End (which
  asks in the page, never a browser dialog). Others see the player and the label.
  While the work is live the page draws the overlay (below) from the steps feed, and once it has ended it lists the
  recording's chapters, with a one-tap Clip it on each failed step and on the final passed one.
- **The embed:** `/embed/agent/<ags_id>?vt=wvt_…` — the picture fills the frame (contained, centred), with the
  `AI agent` label, the curtain state and a small viewer count on it. Its
  CSP `frame-ancestors` is the first-party origins only (Live, Network, Codes, Actor, Node, Tools), never `*`. A
  third-party iframe has no Live cookies, so Codes, Actor or the desk mints the view ticket server-side with the person's
  own token and puts it in the address.

## S2: steps, the overlay, public streams

**Steps.** The agent posts what it is doing as it works:

```
POST /api/streams/agent/<ags_id>/steps       (Authorization: Bearer wpt_…, or the person's session,
                                              or a first-party service token with live.agent_stream.publish)
{ "title": "Run the checkout tests", "status": "failed", "detail": "1 of 2 failed",
  "tests": { "passed": 1, "failed": 1 }, "cost_usd": 0.18, "at": "2026-11-06T10:03:00Z" }
```

`title` is 1–120 characters, `detail` at most 500, both plain text that the house text filters must accept; `at`
defaults to now. Live keeps at most one step a second and 2,000 per stream, and answers `429 steps_too_fast` /
`429 too_many_steps` otherwise. The steps are stored with the stream (`agent_stream_steps`), not with one WHIP session,
so they outlive a reconnect and travel with the recording. `GET /api/streams/agent/<ags_id>/steps` answers the newest
20 oldest first, or only what is newer with `?after=<id>`; the same view rule as the stream applies. The contract is
`live.agent-stream-step@1` (Contracts 0.299.0).

**The overlay.** The player draws the steps — the task, the current step with a blue/green/red/grey status dot, a
timeline of the last twelve ticks, "1 of 2 passing" and the cost when reported, and "worked 42 min". It is never burned
into the video: it stays sharp at any size, screen readers can read it, and the page, the embed and the recording view
draw it from the same feed. Viewers can fold it to one line (the choice is remembered); on a phone it is one line and
tapping opens the timeline sheet. The overlay stays up while the curtain is, so viewers still see what the agent is
doing, only not the screen.

**Public streams.** The owner's Public switch turns on. A public stream appears on the channel's Agents tab, in a
separate "Agents live" row on Live's home after people's streams (never mixed into them), and in `/sitemap.xml` and
`/llms.txt` while it is live, with its recording after. Private and unlisted streams never appear in any of them.
One live agent stream per person (five for Live's owner), unchanged from S1; public costs nothing extra.

**The recording follows the stream down, never up.** A private or unlisted agent stream records private, and so are
its clips (Media's ids are numbers, so an unlisted recording would be a guessable link to the screen); only a public
stream's recording takes the channel's or the slot's default. Turning a public stream private or unlisted makes what
it already recorded private at once; if Media is down or slow then, the narrowing is written down first and the agent
sweep tries again each minute, after a restart or the stream's end too. A private or unlisted stream that ended with a
public recording before this rule is narrowed once by the first sweep. Turning a stream public widens no recording: the
owner publishes one from the recording itself. A step clip is never more visible than the stream, its recording or the
owner's clip default, and the UTC timeline of a private or unlisted agent stream is private as well.

**Shared people watch the recording.** The people a private stream is shared with may watch its private recording:
`GET /api/vods/<id>`, its agent steps and the `/vod/<id>` page ask the sharing system exactly as the view ticket does,
fresh on every read, and once more right before the answer. They play it from a 15-minute signed URL of its file, never
Media's HLS playlist (signed for six hours) or the joined playlist of a recording in parts, which they watch part by
part. Taking them off the share, or making the stream unlisted or public, closes the recording to them at once;
downloading, clipping and editing stay with the owner and staff, and an unlisted link opens the stream, never its
recording.

**Chapters and clips.** Each step whose status is `started` is a chapter at its offset from the stream's start:
`GET /api/streams/agent/<ags_id>/chapters` answers `{ vod_id, chapters: [{ at, title, step_id }] }`. A failed step and
the final passed step can be clipped in one tap (`POST /api/streams/agent/<ags_id>/clips { step_id }`), which cuts five
seconds before the step and fifteen after through OpenVibe.Media's own clip tools. A private or unlisted stream is
clipped by its owner only (the link, a share or a view ticket lets an invited viewer watch, not clip: Media keeps a clip with its
maker, so it would outlast the share taken back); anyone else gets the missing-stream answer, and the visibility is
read again right before the clip is made. `GET /api/streams/agent/<ags_id>` answers `can_clip`, and the page shows
Clip it only when it is true. The general clip route (`POST /api/vods/clips`: a window of the recording, the live edge,
stream time or an uploaded recording) asks the same of every agent stream behind the recording or the live session,
again right before Media is asked, and answers as for a missing VOD.

**The Agents tab.** `/@person` has an Agents tab beside Videos, shown when the channel has agent streams this viewer may
see: live cards carry the last frame, the label, the task, the current step and the viewer count; ended cards carry the
last frame, the task, how long it worked, passed or failed by the last step and the recording. Newest first, with a
counted "More (N)" after twelve.

**Not in S2:** the agent's own chat room (`agent:<ags_id>`), which needs a Chat-side room kind, and the voice work of
S4. Chat is for people; the agent reading it is S5.

## S5: Co-pilot (Contracts 0.303.0)

A stream can be in **Co-pilot** mode, which implies Narrated and turns on the agent's reading of its chat room. The
owner chooses it with the voice controls (`PUT /api/streams/agent/<ags_id>/voice { "mode": "copilot" }`); it needs a
public or unlisted stream and a task's service that says it can read a digest:

```
POST /api/streams/agent/<ags_id>/copilot { "ready": true }   (the task's service, with its publish token)
```

Live makes the Chat room `agent:<ags_id>` when the stream becomes public or unlisted; a private stream has none.
Codes and Actor read Chat's ten-item, 1,500-character digest between steps, always inside the fixed untrusted frame,
and post an answer line, a poll or a credit ("Suggested by @mira") through Chat's `chat.agent-digest@1` and
`chat.agent-poll@1`.

**The four controls.** The owner and the channel's moderators have Pause, Curtain, Mute and End on the stream page,
in the Dock and on the phone:

```
POST /api/streams/agent/<ags_id>/control  { "control": "pause", "paused": true }
                                          { "control": "curtain", "up": true }
                                          { "control": "mute", "muted": true }
                                          { "control": "end" }
GET  /api/streams/agent/<ags_id>/controls   the log (newest first), for the owner and moderators
```

Pause is relayed to the task's service in the state it polls (`paused`, `paused_by`); it stops at the next safe point.
A moderator may not resume a pause the owner set. The overlay says "Paused by @mod". Every press is stored in
`agent_stream_controls` with who pressed it, which control and when; End also stops the room's Co-pilot reading while
the task keeps running off camera. Curtain is S1's curtain, mute is S4's voice mute, and all four act within their
design limits (2 s for pause and end, 1 s for curtain and mute).

## Chat plays (S6)

The mode `chatplays` works the room's queue: the viewers of the stream ask for something with `!do <request>`
in the room on OpenVibe.Chat, vote for it with a thumbs up or `!vote <n>`, and the top request (pinned first,
then the most votes, then the oldest) is the next task for the desk on OpenVibe.Codes.

The owner page carries the controls: **Chat plays** with the time box (5 to 30 minutes, the default 10), the
cap (money) and **Go**. Go arms the session once, so a stream never starts acting on chat unattended.
**Wipe now** joins pause, curtain, mute and end: it stops the run and resets the sandbox, and every press is
logged with who pressed it. Wipe is **off by default** (`AGENT_PLAYS_WIPE=1` turns it on) until the desk
companion that confirms a reset is released and a real Link reset acknowledgment has been verified: while it is
off the press answers 503 `wipe_unavailable` and queues nothing, `GET .../plays/worker` says
`wipe: { available: false }`, and the owner page keeps the button grey. When it is on, the page tells three
answers apart: a refusal (a 4xx other than 408: nothing was asked), an unknown (no answer within 12 s, 408, a
server or network failure, or an acknowledgment without this stream's `wipe_request_id`: it may still reach the
desk) and an acceptance, which then waits for the desk's confirmation.

The mode needs a public or unlisted stream, a task's service that can work the queue, and a budget the owner
set. The desk reports the queue it works; the overlay draws the current request (with who asked for it) and
the next three with their votes.

### The sandbox worker

A chat plays request runs in a network-isolated worker: a container or namespace with no host network, no
credentials, no access to the owner's files, and every egress request through the proxy that applies the
guard. It is never the owner's own Codes worker, Node or desk. That worker does not exist yet, so Live
refuses the mode (409 `chatplays_needs_sandbox_worker`) and the owner page says "Needs the sandbox worker;
coming soon" in as many words.

Only OpenVibe's sandbox worker may register one. It checks in with a Network service token whose principal
holds the capability `live.agent_sandbox.register`, and it names the person it works for in
`X-OV-Subject`; the person must be the stream's owner.

```
POST /api/streams/agent/<ags_id>/plays/worker   the worker checks in (service token, X-OV-Subject)
    body: { "isolation": { "host_network": false, "credentials": false, "profile": false,
                            "egress_proxy": true, "workspace": "ephemeral" },
            "assets": { "worker-image": "<sha256 of the exact bytes>", "guard-proxy": "<sha256>" } }
GET  /api/streams/agent/<ags_id>/plays/worker   is there a worker, and is it healthy? (the owner)
```

`assets` binds the exact bytes when the worker reports digests; the shipped Codes worker reports none and
checks in with `assets` omitted or null. Any other value — `false`, `0`, `""`, `[]`, `{}`, or a digest that is
not a string of 64 hex characters — refuses (422 `sandbox_worker_assets_invalid`). The isolation report may carry nested detail
(egress, limits) beside the five facts — the gate compares it deeply. The last asset change stays on the
owner page until the next change, even across quiet heartbeats.

Every check-in appends a verifiable authorization record (item 32): the attesting principal, the person
it works for, the isolation it reported, and the exact asset digests — name to sha256 of the bytes — so
the approval names the bytes, never a bare name or link. A check-in whose digests are malformed is refused
(422 `sandbox_worker_assets_invalid`) and registers nothing. The gate
(a worker is healthy) consumes the record: the latest record must be the very check-in that last touched
the registry and still match its isolation; a registry row with no matching record is refused
(`sandbox_worker_unrecorded`). When the reported assets change, the new record keeps what it replaced
(`assets_changed`, `previous_assets`) and the owner state read shows both, with when it changed —
a change is recorded and re-attested isolation carries the gate, never a silent overwrite. Whether the
assets changed is decided against the check-in the registry was bound to when this one took the person's lock —
commit order, never the request clock, which same-millisecond and out-of-order heartbeats tie or invert — and
the latest record and latest change are read in that order (`seq`).

History is kept 30 days. An hourly job expires older records, and registry rows nobody has checked in on for as
long, without waiting for a heartbeat. Account deletion erases the person's registry row, records and
projection in one transaction under the same per-person lock a check-in takes, so a heartbeat in flight either
lands before the erasure (and is erased with it) or after it (and finds the person gone).

The owner's own session is refused (403 `sandbox_worker.not_the_worker`), a desk ticket is refused, and a token
without the capability is refused (403 `capability.denied`). An owner who could register a worker would
declare their own unisolated machine a sandbox, and the gate would mean nothing.

Health comes only from the worker's own check-ins: a check-in within the last minute (60 s) that reports the
isolation Live requires. A worker that cannot say it is isolated is not registered at all (422
`sandbox_worker_not_isolated`). The owner can read that state and cannot change it. A worker that falls
silent makes the mode unavailable again.

Live stores no endpoint and never calls the worker: the worker reports, it is not called.

## Parity across surfaces (S5/S6)

Every client surface reaches the same Live routes; what differs is which
capabilities each surface can press or read. The matrix below is the record
(item 31): a cell names the mechanism, `—` means the surface does not carry
that capability by design, and the two known gaps are listed after it.

| Capability | Where it works | How |
|---|---|---|
| Pause / resume | Stream page, Dock | `POST .../control {control:'pause'}` (Dock via Codes `agent-view`); the desk and the task service read `paused`/`paused_by` in the state poll and stop at the next safe point |
| Curtain | Stream page, Dock, desk | The control raises it; the desk may set it (`POST /:id/curtain`) and reads `curtain.up`; viewers see the private screen |
| Mute | Stream page, Dock | The control mutes the voice; the desk stops speaking within a second of the polled `muted` |
| End | Stream page, Dock | The control ends the stream and the co-pilot reading; the task may run on off camera |
| Wipe (S6) | Stream page, Dock | `POST .../control {control:'wipe'}` (live chatplays only, else 409) returns its own `wipe_request_id` and starts a pending request. A desk with the current publish ticket reads its private one-use `wipe_receipt` through `/state` and echoes it only after the reset in `POST .../plays/queue`. Only that current receipt completes the wipe; owners, lists and queue responses never receive it. |
| Ticket revoke (kill switch) | Publisher API only | `DELETE /:id/ticket` (the owner's session counts as publisher): revokes every publish ticket and ends the WHIP session at once; no button on any surface |
| Declare digest-ready | Codes / Actor task service | `POST /:id/copilot {ready:true}` with the publish token; Live refuses copilot mode until then (422) |
| Read the room digest | Codes / Actor task service | Chat `chat.agent-digest@1`: newest 10 items / 1,500 chars, inside the fixed untrusted frame. The desk does not read it (`lines` in its state poll are the voice lines) |
| Post answer / poll / credit | Codes / Actor task service | Chat `chat.agent-poll@1` (2–4 options, 30–120 s) and digest posts, as the room's agent identity; polls and answers arrive as chat lines for viewers |
| Viewer surface | Embedded viewer + chat | Sees the curtain/pause overlays and the agent's lines; carries no controls by design |

Known gaps, recorded so they are not rediscovered as surprises:

- **Wipe is pressed from the Dock, confirmed by the desk.** The Dock shows Wipe
  only for a live chatplays stream, bound to the stream on screen; Codes refuses
  a changed, ended or non-chatplays target, and Live stamps `wiped_at` only when
  the publishing desk echoes the current receipt back. The Dock can confirm
  its own accepted request when a poll for that same stream has its public
  `wipe_request_id`, a null `wipe_requested_at` and a non-null `wiped_at`. A different
  id is not proof of completion, and a second press replaces the pending request.
  Ending a stream or leaving chatplays drops any still-pending request. The
  Contracts desk state (`agent-stream-state.v3`) carries the receipt; owner state
  has only the public wipe fields.
- **Ticket revoke has no button anywhere.** `DELETE /:id/ticket` is the
  publisher API (the owner's session counts as publisher): it revokes every
  publish ticket and ends the WHIP session at once. The owner-facing kill on
  every UI surface is the End control, which ends the stream and (the desk
  being ended) its session; revoke additionally answers the case where the
  desk itself must be cut off mid-session by the owner or the service.
