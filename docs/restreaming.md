# Restreaming

How a live OpenVibe stream is forwarded to other platforms, what each path does to the picture,
what the broadcaster sees, and how the forwarders are kept in step with the stream's lifecycle.

## Two forwarders

| Path | Module | Destinations | What happens to the video |
|---|---|---|---|
| **ffmpeg restreams** | `server/streaming/restream-manager.js` | Twitch, YouTube, Kick, any RTMP/RTMPS or SRT ingest (`restream_destinations` rows) | RTMP source: **codec copy** (nothing re-encoded). Browser/WHIP/JSMPEG source: re-encoded to H.264/AAC on the server with the destination's quality preset |
| **RobotStreamer passthrough** | `server/integrations/rs-passthrough-relay.js` | One robot per stream slot (`robotstreamer_integrations`) | **Zero re-encode**: the source's RTP is pulled from our mediasoup SFU and written straight into a werift peer connection joined to RobotStreamer's SFU |

The RobotStreamer path needs an SFU producer, so it serves browser and OBS/WHIP sources. RTMP and
JSMPEG streams get the chat mirror only (`robotstreamer-service.js` skips the relay for them
instead of letting it wait for a producer that never comes).

## Latency

- Output muxing is real-time on every path: `-muxdelay 0 -muxpreload 0 -flush_packets 1`.
- Encoded paths use `-tune zerolatency`, CBR, 2-second closed GOPs and a **1× VBV** (`bufsize =
  bitrate`), which is about a second less end-to-end than the previous 2× buffer at the same
  bitrate. Custom bitrates keep the 1× rule.
- RTMP sources are forwarded with `-c copy`, so their latency is the platform's own.
- The RobotStreamer relay adds no encoder at all; its latency is the network path to RS plus RS's
  own WebRTC playout. Keyframe requests from RS are relayed to the source encoder (rate-limited
  to one per 2 s so a lossy link cannot turn into a keyframe storm).
- SRT destinations take a `latency` (receiver buffer) per destination; 120 ms is libsrt's default
  and right for a same-continent ingest, 300–600 ms for intercontinental or Wi-Fi hops.

## SRT destinations

A destination whose server URL starts with `srt://host:port` is sent as MPEG-TS in caller mode
(`pkt_size=1316`). The "stream key" field becomes the SRT `streamid`; the destination's
`srt_latency_ms` and optional `srt_passphrase` (10–79 characters, AES per the SRT spec) travel as
URL options. The passphrase is stored server-side and never returned to the client
(`has_srt_passphrase` only). Command lines in the log are redacted (`server/utils/redact.js` masks
`passphrase=`, `streamid=` and the key segment).

## Live acknowledgement and errors (ffmpeg)

ffmpeg is spawned with `-progress pipe:1 -stats_period 1`. The first progress block with
`frame > 0` (or `out_time > 0` for a codec copy) is the **live** signal — it means the ingest
accepted the stream and is taking data. Before this the dashboard guessed "Live" after 15 s
regardless. If no progress arrives within 20 s the run is killed with a "no response from the
ingest" error so the retry machinery and the dashboard see a real failure instead of a
"Starting…" that never ends.

The last stderr lines of a failed run are kept raw (`session.lastErrorRaw`, logged) and mapped to
a sentence a streamer can act on (`RestreamManager.friendlyFfmpegError`): rejected key, unreachable
or unresolvable ingest, TLS failure, connection closed by the platform, SRT passphrase mismatch,
bad encoder option. Restarts back off exponentially (5 s → 2 min, 30 attempts); a destination
that never went live and crashes four times in a row is put in a persisted cooldown
(circuit breaker) so it is not hammered on every go-live. A start that never got as far as
spawning FFmpeg (no broadcaster, no producer yet, the SFU refusing the consumers) is retried on
that schedule but does not count as a crash. A restart caused by the source changing does not
use this schedule at all (below).

A run killed by the 20 s rule exits with code 0, as a clean end does. It is marked as a failure
from inside the run, so it is retried instead of being left `idle`: on 2026-12-17 both outputs
of stream 3400 went idle that way while the stream was still live and never came back. Only an
FFmpeg that ends by itself with code 0 leaves a restream `idle`.

`GET /api/restream/status` returns, per live stream and destination: `status`, `platform`,
`transport` (`rtmp`/`srt`), `liveAt`, `uptimeMs`, `restartAttempts`/`maxRestartAttempts`,
`nextRestartAt`, `lastError` and the latest `progress` (`fps`, `bitrate_kbps`, `speed`,
`dropped`, `frame`). It also carries `robotstreamer[streamId]` — the passthrough state below.

### Following a broadcaster who reconnects (ffmpeg restreams)

A broadcaster whose network drops produces again on a new transport while the old producers stay
open on the dead one. `findProducerByKind` answers "the newest producer whose ICE is up", which
is the lingering one about half the time, so a restream start takes the producer that is
**really sending** instead: two byte readings 400 ms apart (`webrtc-sfu.producerBytesById`); a
producer counts when its bytes rose (or it appeared during the sample), it is not paused and its
transport's ICE is up. The SFU's own choice still wins when it is sending, so a screen share next
to the camera does not replace the camera. After 3 s of nothing sending the room's producer is
taken as it is (a paused camera must not starve a start), and a start waits up to 2.5 s for a
microphone, which a studio publishes a moment after the camera.

While a run is up, its session remembers which producers it consumes and looks every 5 s — and
300 ms after any producer appears or goes away in the room — at whether its own producer has gone
quiet while the room sends from another. If so, the run is stopped and another started 300 ms
later; a run that is still receiving is never moved for a newer producer alone. That is a
**source-change restart**: it does not wait on the crash back-off and does not count toward the
circuit breaker, because nothing was wrong with the destination (the rapid-crash rule used to
double the wait to 10 s on every video-first start). A producer going away restarts only the
sessions that are on it. The next run waits for the FFmpeg it replaces to have exited before it
connects, so there is never a second output on the same stream key.

A stop that lands while a start is waiting — for a producer, for the database, for the SFU's
consumers, or during the 3 s RTMP start-up delay — ends that start: nothing is spawned, and
whatever was created (PlainTransports, the SDP file) is closed.

## RobotStreamer passthrough lifecycle

The relay must never outlive its source: RobotStreamer keeps a robot "live" for exactly as long
as our producers exist on its SFU, so a relay left running after the streamer stopped shows RS
viewers a live robot with a black picture. The session therefore ends on any of:

1. `producer-removed` for the video producer the relay forwards, with no replacement within 20 s (tab closed, room
   closed);
2. the stream row going not-live (checked every 5 s as a backstop for end paths that never
   touch the SFU room — stale-heartbeat sweeps, an ingest handler calling `db.endStream`);
3. an explicit stop: the broadcaster's **Stop** button (`POST /api/robotstreamer/restream/stop`),
   the integration being disabled, or any of the stream-end paths below.

RobotStreamer now and then misses a sign-off and shows the robot live with nobody in its room, so 2.5 minutes after an
end Live looks at the robot's page and, while it still shows online with nobody sending there, signs off again (at most
six times, with growing waits; a new go-live ends the check at once; `server/integrations/rs-signoff.js`). The end is
kept on the slot's row (`passthrough_ended_at`), so a restart of Live looks again, and the streamer's RobotStreamer row
says "RobotStreamer still shows you live. Signing off again." until it is offline.

### Following a broadcaster who reconnects

A broadcaster whose network drops produces again on a new transport while the old producers stay open on the dead one
(viewers, the recorder and restreams move to the new one through `findProducerByKind`). The relay follows too: on a
producer added in the room, on its own producer closing, and on a stall of 2.5 s it asks for the producer viewers get,
and when that differs it moves its ingest there (a new plain consumer, the old one closed). Its RobotStreamer producer,
SSRC and consumer stay. The first packet from the new source sets offsets that continue RS's sequence at last + 1 and
advance its clock by the time that passed, and a keyframe is pulled at once, so RS viewers see a short freeze, never the
cut a restart causes. A video stall of 10 s whose own consumer is gone gets a fresh consumer on the same producer. A
source that changed codec still restarts (RS was told one codec). `source_switches` in the status counts these. Before
2026-10-26 the relay sampled the producer once: on stream 2781 it forwarded a dead producer for 32 minutes, black on
RobotStreamer while openvibe.live played.

Restarts (RS websocket closed, ICE/DTLS to RS lost, the run throwing, a source with no replacement)
first re-check that the source is live, then back off 3 s → 30 s and give up after
12 consecutive attempts. A run that stayed live for a minute resets the counter. A session that
gave up stays visible as `failed` with its reason until **Retry**
(`POST /api/robotstreamer/restream/start`) relaunches it.

`rsPassthroughRelay.status(streamId)` (in `/api/restream/status`) reports `state`
(`starting | live | restarting | failed`), `restarts`, `last_error` / `last_restart_reason`,
`next_restart_at`, `uptime_ms`, `video_codec`, `has_audio`, `keyframe_requests`, `ingest_stalls`, `source_switches`
and RS's own RTCP view of us (`rs.loss_pct`, `rs.rtt_ms`, `rs.nacks`, `rs.plis`).

While a run is live, `audio` says whether sound really reaches RobotStreamer, apart from the video
(`server/integrations/rs-audio-watch.js`): `none` (a video-only source), `waiting`, `flowing`, `silent` (every
audio level for 30 s was quieter than -70 dBov: a muted or dead microphone), `stalled` (no audio from the source
for 5 s) or `failing` (audio arrives but none was sent on to RobotStreamer, or RobotStreamer took no audio
producer). With `ok: false` the dashboard shows **Live, no sound** and the one line in `note`. Levels come from the
source's audio-level RTP extension; without it (`level_known: false`) silence is never claimed.

## Every stream-end path stops the forwarders

| End path | Where | Stops |
|---|---|---|
| Streamer ends the stream | `DELETE /api/streams/:id` | RS, chat relays, AI bots, restreams (via room close), voice channel |
| Broadcaster socket gone for 60 s | `broadcast-server.js` grace timer → `_stopForwarders()` | RS, restreams, chat relays, AI bots |
| OBS stops (RTMP `donePublish`) | `index.js` `rtmpServer.on('unpublish')` | restreams, RS, chat relays, AI bots |
| WHIP session ends | `whip-handler.js` `endActiveWhipStream` | restreams, RS, chat relays, AI bots, room |
| No heartbeat for 5 min | `index.js` stale sweep | RS, chat relays, AI bots, restreams, room |
| No video or audio for 30 min, page still open (dead air, `LIVE_DEAD_AIR_MINUTES`) | `index.js` stale sweep + `streaming/dead-air.js` (the SFU room's producer bytes, read each minute); the streamer gets a notification | the same as a stale stream |
| Admin force-end | `DELETE /api/admin/streams/:id` | RS, restreams, chat relays, AI bots, room, SFU room, voice channel |
| Process shutdown | `index.js` SIGTERM handler | `rsPassthroughRelay.stopAll()` closes each RS peer so RS's viewers get `consumerClosed` immediately |

## Dashboard

The live-controls restream panel (`public/js/broadcast.js` `updateRestreamControlPanel`) polls
`/api/restream/status` every 5 s while live and shows, per destination, a badge (Idle / Starting /
Live / Error / Failed / Paused) plus a detail line: uptime, fps and bitrate, an encoder-behind
warning when `speed < 0.95×`, dropped frames, the last error, and a countdown to the next retry.
The RobotStreamer row is driven by the server's passthrough state when the server relay owns the
robot (its Start/Stop reach the server; before, the button only touched the browser's unused
publisher). The stream-slot settings form (`broadcast-workspace.js`) exposes per destination:
quality preset, video/audio bitrate, fps, x264 encoder speed, and for `srt://` URLs the latency
and passphrase.

## Your page there

`server/profiles-elsewhere/` keeps your page on another site in step with what you set on OpenVibe.Live: one small
file per site (`fields()`, `check(field, value)`, `read`, `write`) and one common part (`index.js`). RobotStreamer is
complete: its name, description and button rows. Twitch, YouTube and Kick take the title (below) and have their own
screen.

What the common part promises, for every site:

- Only the owner of the stream slot reads or writes its page (403 for anybody else, staff included).
- One write at a time per account there: two slots on one RobotStreamer account are written one after the other.
- Read, change only what differs, write everything back, read again and compare. Nothing is written when nothing
  differs. A field the site refused is an error in the site's own words (RobotStreamer answers `status: true` with
  `error[]`, so its own robot and field are looked for there). A save with a field the site cannot take before any
  call (a category it does not have) sends nothing, the other fields neither. One the site took part of (Twitch's title,
  then its description refused) keeps what stood there before each field it changed, so Take back undoes it.
- The five versions before the last changes of each field are kept in `page_elsewhere_versions` (migration 0098), so
  a change can be taken back after a restart too. They are the slot owner's rows: they are in the person's export and
  are erased with the account (`server/auth/account-data.js` finds them by `user_id`). Take back writes a kept version
  as it was, the button fields we do not know with it. They are filed by page: one robot, one Twitch or Kick channel,
  one YouTube broadcast.
- A save and a take-back name the page they were shown (`page_ref` from the GET). The YouTube page is the live or
  next broadcast, so it can be another one by then: without `page_ref`, or once that broadcast is gone, the answer is
  409 `code: page-moved` and nothing is written over the next broadcast; the screen then shows the one there now.
- At most one save a minute per account (429 with `retry_after`). The stream-title mirror is outside that count: every
  new title still reaches the robot's name as often as it changes, as before.
- Tokens never leave the server: answers carry only the fields, and an error that would name a token has it cut out.
- The description is drawn as HTML in other people's browsers: only what the slot's owner typed goes in. The title
  mirror can write the name only. The button rows, too, are the owner's typing only.

The routes (off unless `LIVE_PAGES_ELSEWHERE=1`; they answer 404 otherwise):

| Call | Body | Answer |
| --- | --- | --- |
| `GET /api/streams/managed/:id/elsewhere/:site` | | `{ site, fields, page, page_ref, versions }` (`page`: only the fields that site has; `page_ref`: which page it is; `versions`: how many are kept for it, per field) |
| `PUT /api/streams/managed/:id/elsewhere/:site` | `{ name?, description?, category?, panels?, page_ref }` | `{ changed, page }`, or `{ error, problems }` (400), `{ error, needs_scope, relink_url }` (403), `{ error, code: 'page-moved' }` (409), `{ error, refused }` (422), `retry_after` (429) |
| `POST /api/streams/managed/:id/elsewhere/:site/take-back` | `{ field, page_ref }` | `{ changed, page }`, or 409 when there is nothing to take back or the page is another one |
| `POST /api/streams/managed/:id/elsewhere/:site/check` | `{ field, value }` | `{ problems }`: that site's rules as you type; nothing is read or sent anywhere |

`:site` is `robotstreamer`, `twitch`, `youtube` or `kick`. Twitch, YouTube and Kick use the account linked to the
slot's destination (`restream_destinations.connection_id`), its token refreshed the way `platform-oauth.js` refreshes
it for going live.

`panels` is the list of rows of the robot's first panel: `[{ label, from?, buttons: [{ label, command, price, style:
{ bg, text }, from? }] }]`. `from` names where a row (its index) or a button (`[row, button]`) was in the GET's
`panels`: the fields we do not know (`keycode`, `alt_keycodes`, `sound` …) come from there, never from what is sent. A
new button (no `from`) has none of them but its keys: a `keycode` and up to four `alt_keycodes` sent with it (key codes
8 to 255; see [Keys on robotstreamer.com](#keys-on-robotstreamercom)). The panel's other fields and any further panel
stay as they were. A button's keys count in "what changed": rows that differ only in their keys are written, and a
page there that does not keep them answers 502 ("did not keep your panels").

### The screen

In the Go live screen, a slot's Restream list shows its RobotStreamer card; with the switch on, the card has **Your
page there** (`public/js/page-there.js`, `public/css/features/page-there.css`). It opens an OpenVibe sheet with two
tabs:

- **Page**: the name; the description with its count of characters and the problems as you type (in plain words, with
  the character where each is); three ready parts put in at the cursor ("Two pictures side by side", "One wide picture
  with a link", "A line of links"), whose picture fields say a picture must be on i.imgur.com and refuse another
  address there and then; and a preview drawn as RobotStreamer draws it, at 349 px (Phone) or 709 px (Computer), in a
  sandboxed frame without scripts whose own policy lets pictures come from i.imgur.com only (Live's own `img-src` names
  i.imgur.com for it). On a computer the preview is beside the text.
- **Buttons**: each row with its label and buttons (label, command it sends, price, colour, text colour), the row drawn
  in its colours under it; add or remove buttons and rows. **Add steering buttons** adds one row, "Steer the game":
  Forward, Back, Left, Right, Harvest and Water, on the keys 38, 40, 37, 39, 32 and 88 (the arrows, Space, X) with W, S,
  A and D as the arrows' `alt_keycodes`, each set to **Play it on your stage** with up, down, left, right, a and b. It
  only fills the form (a command already used gets a number after it); Save puts it on RobotStreamer, and the buttons
  that were there stay.

Save sends only what changed; Take back puts the open tab's field back as before the last save. While a save runs the
sheet holds still (nothing in it takes typing), so the rows written on RobotStreamer and what each press does here are
the ones shown when Save was pressed. What a press does is checked (`…/presses/check`) before the rows are written, so
a choice that would be refused, such as a stage button with no word, stops the save with nothing written. A save
belongs to the slot it was pressed on: closing the sheet and opening another slot's while it runs leaves the other slot
untouched (every write names the first slot and its `page_ref`, and nothing is drawn on the other sheet). Every box
keeps its height while you type, so nothing below the text moves.

Twitch, YouTube and Kick open the same sheet from their destination card, when the destination has a linked account:
**Your Twitch page**, **Your YouTube broadcast**, **Your Kick channel** (`page_there` on the destination,
`ovPageThere.openSite`). It shows only the fields that site has (`fields()`), each with its count against the site's
limit and its problems in plain words as you type (the same `/check`), Save (only what changed) and Take back for a
field once a save has kept its version. A field whose permission the link lacks is said before anything is typed
(`missing` and `relink_url` in the GET): **Link again** asks for it, and the field stays shut until then. What the site
has no API for is one quiet line at the end (`no_api`, below). YouTube without a live or upcoming broadcast says so
and offers nothing to save.

Links in the description cannot hold an `@`: `https://openvibe.live/to/<name>` is a 302 to `/@<name>` (404 for a name
that is nobody's; a bare `/<name>` stays 404).

### What a press does

A visitor's press on one of your robot's buttons reaches your RobotStreamer control socket (measured 12-28: `{ user,
user_id, command, key_position, robot_id }`, first `down` then `up`). In the **Buttons** tab, **Presses on your
stream** has a switch, off to begin with, and the seconds before the same button works again (0 to 600); each button
has **What it does on your stream**:

- **Nothing here** (the start).
- **Play one of your sounds**: a channel sound by its `!command` (the box suggests your sounds); Chat plays it, as a
  `!sound` from a RobotStreamer chatter.
- **Read out a line you write**: up to 200 characters, read aloud by Chat's speech as your own line.
- **Show "NAME pressed LABEL" on your overlay**: the overlay alert feed's `element` moment.
- **Say "NAME pressed LABEL" in chat**: a system line in your chat (not kept, not read out).
- **Play it on your stage**: a word for the game on the stage of the robot this slot shows on OpenVibe.Bot (the slot's
  own robot, else the channel's; none, nothing): `up`, `down`, `left`, `right`, `a`, `b` or one of the game's own
  buttons. Live sends it as Bot's `stageRelay` with the presser as an `rs` anon player, the way a relayed chat `!word`
  goes (`server/integrations/chat-relay-service.js`), so the game's switch for signed-out players (`settings.guests`)
  decides, and a key takes one step. When the stage has no such word Bot answers `handled: false` and nothing happens. The robot the slot shows is
  read again at most every 5 seconds; when two reads overlap the newer one is the answer, and an older read that ends
  later steers nothing and is not kept.

`server/integrations/rs-presses.js` does it. While a slot with a RobotStreamer connection is live and the switch is on,
Live keeps one socket per robot to `control_service` (`wss://host:port/echo`, first message `{ type: 'connect', token,
robot_id, owner_id, sub_type: 'connect-broadcasting' }`, `RS_PING` lines ignored). A socket that drops is opened again
after 2, 4, 8 … seconds (at most 60; back to 2 after one that stayed up 30 s). It closes when the stream ends and when
you turn the switch off; saving the switch on while you are live opens it at once. A restore drill (`LIVE_DRILL`) never
opens one.

What a press may do, and nothing more:

- Only a command you mapped, on `down` only (never `up`), from your own robot. Any other command, as a stranger can
  send any, does nothing and counts for nothing.
- One press in 5 seconds a person (by RobotStreamer id, or by name for an anonymous visitor), one in a second a robot,
  and your own wait per button. Steering is faster: a button that plays on your stage takes one press in 300 ms a
  person and at most ten a second a robot, counted apart from the others, and your wait per button is not for it.
- The presser's name is text: one line, control characters out, 40 characters at most, `anon` for none. A name your
  channel hid or banned on RobotStreamer, and a name the word filter flags, do nothing.
- Nothing a presser sends is ever read aloud: a spoken line is only the words you wrote.

| Call | Body | Answer |
| --- | --- | --- |
| `GET /api/streams/managed/:id/elsewhere/robotstreamer/presses` | | `{ on, cooldown, commands: { <command>: { label, does, sound?, say?, stage? } } }` |
| `PUT /api/streams/managed/:id/elsewhere/robotstreamer/presses` | the same | the same, or `{ error, problems }` (400) |
| `POST /api/streams/managed/:id/elsewhere/robotstreamer/presses/check` | the same | `{ problems }`: the same rules, nothing saved |

The slot's owner only (403 for anybody else), behind `LIVE_PAGES_ELSEWHERE` like the rest of this section. The choice
is Live's own (`robotstreamer_integrations.button_presses`, migration 0099), so saving it sends nothing to RobotStreamer;
a save of the button rows saves it again, since a press finds its button by command and names it by label.

### Keys on robotstreamer.com

Measured 12-31 on robot 6980 in a real page (headless Chrome, an anonymous visitor, 1280 px wide), and read in the
page's own code (`makeButton`, `setupHotkey` in `rs_bundle*.js`):

- A key presses a button: one press of G (the gavel button's `keycode` 71) sent `{ type: 'command', command: 'gavel',
  key_position: 'down' }` and then `up` on the control socket, the same as a click. So the arrows (38, 40, 37, 39),
  Space (32) and X (88) work once a button has them.
- `alt_keycodes` work the same, on a free button only (price 0); a paid button answers its `keycode` alone.
- Keys do nothing while anything on the page has focus: a viewer typing in chat steers nothing.
- The arrows and Space do not scroll it: robot 6980's page was exactly the window's height at 1280 × 800 and at
  1280 × 420, and ArrowDown moved nothing. The page stops them scrolling (`preventDefault`) only after the viewer has
  clicked the video, so a page that is taller than its window may still scroll on an arrow until then. Phones have no
  keys: their viewers tap the buttons.

### RobotStreamer's rules

Measured on robot 6980 on 2026-12-28. Saving is `POST /v1/get_user_settings`, then `/v2/set_user_settings` with the
whole account and every robot: a robot left out is deleted. A refused description leaves the old one.

| Field | Rule | Our words when it is broken |
| --- | --- | --- |
| Name | 1 to 140 characters, one line; emoji, quotes, @ and % pass | "The name is 150 characters; RobotStreamer takes at most 140. Take out 10." |
| Description: length | at most 7000 characters | "It is 7010 characters; RobotStreamer takes at most 7000. Take out 10." |
| Description: characters | letters a-z and A-Z, digits, space and `. , < > = ? & : / - _ # ! $` only | `'` `"` backtick: "A quote mark is not allowed there. Leave it out." Line break: "A line break is not allowed. Use <br> instead." Tab, @, and any other (`% ; + * ( ) [ ] { } ~ \| ^ \`, accents, emoji): said by name |
| Description: tags | `<img>`, `<br>` and `<a>` only; `</a>` closes a link; comments `<!-- -->` pass | "The tag <div> is not allowed. RobotStreamer takes only <img>, <br> and <a>." |
| `<img>` | `src`, `width`, `height` only; `src` starts with `https://i.imgur.com/` (`http://` passes too), has no `?`, ends in `.gif`, `.png` or `.jpg`; sizes are numbers | "A picture must be on imgur: its address starts with https://i.imgur.com/." |
| `<a>` | `href` only, any address (`#jump`, `mailto:` pass), but no `@` or `%` in it | "<a> takes only href. Leave out target." |
| `<br>` | nothing more | "<br> takes nothing more. Leave out class." |
| Button rows | at most 12 rows of 6 buttons (the most seen to pass); a row without buttons is a headline and needs its label | "At most 12 rows. Take out 1." "Row 2: the label is empty. Type one." |
| A button | label 1 to 40 characters, command 1 to 100, one line each, no `<` or `>`; price a whole number 0 to 1000000; colours six hex digits without `#` | "Row 1, button 2: the colour is six hex digits, like 2a6dd9." |

Attribute values are written without quotes (`<img src=https://i.imgur.com/abc.png width=300>`): a double quote is
never sent. RobotStreamer draws the description centred, 12 px on a phone and 14 px on a computer, grey on
rgb(44, 44, 50), 349 px wide on a 360 px phone and 709 px at 1280; pictures at most 100 % wide and 1000 px tall;
links open a new tab. An open page reads the name and description again every 30 to 60 seconds.

Tests: `test/pages-elsewhere-robotstreamer.test.js` (a stub of RobotStreamer that saves the whole account, deletes a
robot left out and answers `status: true` with `error[]`; never the real site), `test/page-there-chrome.test.js` (the
screen at 390 and 1280 px, dark and light), `test/page-status.test.js` (`/to/<name>`), `test/rs-presses.test.js` (what a press does, against a stub control socket:
the mapping, the limits, a stranger's command, reconnect, stream end, drill mode, the owner-only routes).

### The title on Twitch, YouTube and Kick

A destination linked to an account has **Keep title** in its edit form (`keep_title`, off to begin with). With it on,
every title the streamer saves on the slot (Go live page, slot settings, Auto title, both v1 and v2) is sent to that
site too, each site on its own. Only the slot owner's own titles: staff who edit someone's slot change it on OpenVibe
only, never on the streamer's account there (the page editor refuses them too). Each site on its own: what it answered is said on that destination's row (`page_error`, empty when it took it), and one
site failing stops no other. RobotStreamer keeps mirroring the title to the robot's name as before, without the switch.

A site's permission is asked for only when a field that needs it is switched on: a link made without it keeps
restreaming as before. Turning Keep title on for a link without it saves the switch and puts **Link again** on the
row; that sign-in asks for the one more scope and keeps those already given.

| Site | Field | What it takes | Call (scope) |
| --- | --- | --- | --- |
| Twitch | Stream title | 1 to 140 characters | `PATCH /helix/channels` (`channel:manage:broadcast`) |
| Twitch | Category | a name exactly as Twitch writes it (`GET /helix/games?name=`) | `PATCH /helix/channels` (`channel:manage:broadcast`) |
| Twitch | Channel description | at most 300 characters, one line, no `<` or `>` (Twitch removes line breaks and escapes them) | `PUT /helix/users?description=` (`user:edit`) |
| YouTube | Broadcast title | 1 to 100 characters, no `<` or `>` | `liveBroadcasts.update`, part `snippet` (`youtube`, every link has it) |
| YouTube | Broadcast description | at most 5000 characters, no `<` or `>` | the same |
| Kick | Stream title | at least 1 character; no longest is documented, Kick's own refusal is shown | `PATCH /public/v1/channels` (`channel:write`) |
| Kick | Category | a category Kick has (`GET /public/v2/categories?name=`) | the same |

YouTube: the broadcast changed is the live one, else the next upcoming one; with neither there is nothing to change
and the row stays quiet (going live makes a broadcast with the slot's title). Each `liveBroadcasts.list` and
`liveBroadcasts.update` costs 1 unit of the day's quota, counted with the go-live calls; once 85 % of the day's quota is
used, no title is written (it is kept for going live). A title longer than a site takes is cut to its length.

### What each site has no API for

- **Twitch:** the panels under the stream (About), the banner, the offline image and the profile picture have no
  write in the Helix API. The channel description (the short bio) is the only text.
- **YouTube:** the channel's About text, banner and links are not in `liveBroadcasts`; only the broadcast's own title,
  description, category and thumbnail are (the thumbnail and category are not built).
- **Kick:** the channel description, bio, social links and banner can be read (`channel:read`) but the public API has
  no write for them; only the stream title, category and custom tags (not built) can be changed.

Tests: `test/pages-elsewhere-more-sites.test.js` (stubs of the three APIs answering as their documentation says;
never a real site) and `test/page-there-sites-chrome.test.js` (the sheet at 390 and 1280 px, dark and light, over a stub;
never a real site).

## Tests

- `test/rs-passthrough-lifecycle.test.js` — stop-when-source-ended, backoff, cap, relaunch, status.
- `test/rs-passthrough-follow.test.js` — following a reconnect: the rebase (sequence and clock across wrap-around), a
  simulated switch reaching RS as one contiguous stream, and the wiring (a stale producer closing is ignored).
- `test/restream-manager-lifecycle.test.js` — URL building (RTMP/RTMPS/Kick/SRT), per-transport
  output flags, 1× VBV, friendly errors, and the progress-based live ACK against a real ffmpeg.
- `test/restream-reconnect.test.js` — the reconnect decisions: which producer a start takes, fast source-change
  restarts, one output per destination, nothing left behind by a stopped start, the no-data retry.
- `test/rs-passthrough-ssrc-filter.test.js`, `test/rs-chat-bridge-single-flight.test.js` — earlier
  regressions.
