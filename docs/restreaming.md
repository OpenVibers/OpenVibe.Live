# Restreaming

How a live OpenVibe stream is forwarded to other platforms, what each path does to the picture,
what the broadcaster sees, and how the forwarders are kept in step with the stream's lifecycle.

## The forwarder

| Path | Module | Destinations | What happens to the video |
|---|---|---|---|
| **ffmpeg restreams** | `server/streaming/restream-manager.js` | Twitch, YouTube, Kick, any RTMP/RTMPS or SRT ingest (`restream_destinations` rows) | RTMP source: **codec copy** (nothing re-encoded). Browser/WHIP/JSMPEG source: re-encoded to H.264/AAC on the server with the destination's quality preset |
## Latency

- Output muxing is real-time on every path: `-muxdelay 0 -muxpreload 0 -flush_packets 1`.
- Encoded paths use `-tune zerolatency`, CBR, 2-second closed GOPs and a **1× VBV** (`bufsize =
  bitrate`), which is about a second less end-to-end than the previous 2× buffer at the same
  bitrate. Custom bitrates keep the 1× rule.
- RTMP sources are forwarded with `-c copy`, so their latency is the platform's own.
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
`dropped`, `frame`).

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

## Every stream-end path stops the forwarders

| End path | Where | Stops |
|---|---|---|
| Streamer ends the stream | `DELETE /api/streams/:id` | chat relays, AI bots, restreams (via room close), voice channel |
| Broadcaster socket gone for 60 s | `broadcast-server.js` grace timer → `_stopForwarders()` | restreams, chat relays, AI bots |
| OBS stops (RTMP `donePublish`) | `index.js` `rtmpServer.on('unpublish')` | restreams, chat relays, AI bots (with the hold on, a feed to OpenRestream lost without a goodbye is held there: see [The stream that never drops](#the-stream-that-never-drops)) |
| WHIP session ends | `whip-handler.js` `endActiveWhipStream` | restreams, chat relays, AI bots, room |
| No heartbeat for 5 min | `index.js` stale sweep | chat relays, AI bots, restreams, room |
| No video or audio for 30 min, page or OBS still connected (dead air, `LIVE_DEAD_AIR_MINUTES`) | `index.js` stale sweep + `streaming/dead-air.js` (read each minute: the SFU room's producer bytes, a connected OBS's media messages, counted again from a reconnect, the JSMPEG relay's last bytes); a silent OBS has its connection closed once its stream is ended (while it is being ended, a reconnect on its key is refused and no reconnect grace is kept; after it, OBS gets a new stream); the streamer gets a notification | the same as a stale stream |
| Admin force-end | `DELETE /api/admin/streams/:id` | restreams, chat relays, AI bots, room, SFU room, voice channel |

## Dashboard

The live-controls restream panel (`public/js/broadcast.js` `updateRestreamControlPanel`) polls
`/api/restream/status` every 5 s while live and shows, per destination, a badge (Idle / Starting /
Live / Error / Failed / Paused) plus a detail line: uptime, fps and bitrate, an encoder-behind
warning when `speed < 0.95×`, dropped frames, the last error, and a countdown to the next retry.
The stream-slot settings form (`broadcast-workspace.js`) exposes per destination:
quality preset, video/audio bitrate, fps, x264 encoder speed, and for `srt://` URLs the latency
and passphrase.

## A person on OpenRestream

For a person whose restreams go through OpenRestream (`LIVE_RESTREAM_BY`, `users.restream_by`:
`server/openre/restream-by.js`), the Restream sheet, the Go live panel, the slot settings and every
`/api/restream/*` route read and write their destinations at OpenRestream, as that person
(`server/openre/destinations.js`, through `openvibe-sdk/openre`). The answers keep Live's shape: each
destination keeps a number (`openre_destination_refs`: the id of the Live row it was moved from, or a
new one), the key shows only its last four, and `/status` is the stream's outputs there in the words
of Live's own status. Live's own switches of a destination (chat relay, keep the title, PowerChat)
stay in that table, and what acts on them reads them there: the chat relay's bridges, keep the title
and its error, the slot's linked account, and PowerChat's relay and count switches
(`destinations.ownOf`). Live's old rows of a person who moved are read by none of them. Turning a destination on, or pressing Start, during a stream hands the stream's
one feed over (`server/openre/live-feed.js`); the feed's plain transports are tagged
`appData.openreFeed`, so a Live restart takes them back and no platform reconnects.

A stream that comes in by RTMP (OBS) or JSMPEG goes there too: Live announces its loopback copy
(`source: { kind: 'flv' | 'mpegts', url }`, the RTMP server's HTTP-FLV or the JSMPEG relay's MPEG-TS, the
addresses Live's own restream reads) and OpenRestream reads it from there (it takes one only on the ports
named in its `OPENRE_LIVE_FEED_SOURCES`). The url holds the stream key and is never logged or listed. When
OpenRestream takes none, or the JSMPEG stream sends its sound to a second port, Live restreams the stream
itself as before and only the log says so. After a Live restart the OBS stream's feed waits for OBS to
reconnect and keeps the same session; a JSMPEG one is announced anew. A Start pressed while a feed still
waits (OBS not connected yet, the studio's first producer) goes out once the feed is up. When
OpenRestream refuses the address only on a retry after a 5xx, Live restreams the stream too, and does not
offer it there again until it ends.

A place linked to an account (Twitch, YouTube or Kick connected in the tab) starts fresh there as it
does on Live (`server/openre/linked-ingest.js`): before the feed is announced, every such place that
starts with it asks its platform at once, all together, through the same
`platform-oauth.js resolveIngestForConnection` Live's own restreams use (Twitch's and Kick's current key,
YouTube's broadcast with the stream's title, auto start and stop, the quota notes). A new address or key
is written to the place there first; a Start pressed, or a place turned on during the stream, does the
same for that place. Once per stream and place for half an hour: a retry, a new OpenRestream worker or a
studio that comes back keep the key and broadcast they have, and a resume after a Live restart reuses
YouTube's live broadcast. A platform that fails or takes more than 5 s holds nobody back: that place
starts with the key it has there, and its late answer is still written for the next try.

The viewer counts (`getExternalViewerCountsForUser`, `POST /viewer-counts`) and the channel page's
"also live on" links read the person's destinations there and their outputs (`destinations.slotRows`,
`channelView`), each answer kept 15 s so a busy channel page asks OpenRestream a few times a minute; a
change through the tab is seen at once.

### The stream that never drops

When OBS's connection goes away, the places of a person on OpenRestream keep the stream, with a "Back in a moment"
card, for the person's own minutes there (off, 2, 5, 15 or 60; 5 to begin with), and a come-back goes on as the same
stream everywhere. OpenRestream holds a session whose source was lost (its `OPENRE_HOLD`); Live's part is to not end it.
`LIVE_OPENRE_HOLD=on` switches that on (off by default: every loss ends the session, as before).

- **An end** ends the session there at once: an encoder that says goodbye (RTMP `FCUnpublish`, `deleteStream` or
  `closeStream` before its socket closes: `rtmp-server.js` `saidGoodbye`), End pressed on any device or through the
  API (`DELETE /api/streams/:id`), staff ending it, a Stop pressed on one of the places, End now in the Restream tab,
  and going live with another slot or kind (the studio after OBS).
- **A loss** is not an end: OBS's socket gone with none of these (the process killed, the cable pulled, a timeout), a
  stall Live gives up on (the stale sweep), a Live restart. `restream-manager.js stopAllForStream(id, { lost: true })`
  lets the feed go without an end (`live-feed.js release`); Live keeps it as held.
- Live's own stream does exactly what it did: it waits 90 s for the same key (`resume-grace.js`) and then ends, with its
  page, notices, recording and points as before.
- **A come-back** announces the same slot and kind again. Within Live's 90 s it is the same Live stream; after them it
  is a new one, and OpenRestream goes on in the held session (201 `resumed`), so no platform reconnects. OBS lost again
  before OpenRestream's answer to that announce lands is a loss too: the session stays held, and the late answer
  (`live-feed.js settleLate`) ends nothing; a goodbye then ends it once.
- **An end that does not reach OpenRestream** (5xx, timeout) keeps the session held: End now answers 502 and can be
  pressed again; a held session is forgotten only once OpenRestream confirmed the end (or has it no more: 404, 409).
- **An end still on its way when OBS comes back** (OpenRestream slow): a second press waits for the first, and a
  come-back answered with the session being ended waits for that end and is announced again, into a new session, so it
  is never left fed to the session the end takes down (`live-feed.js endedByLive`).
- **Nobody comes back:** OpenRestream ends the session by itself after the person's minutes.

While a session is held, the Restream tab has one line above the places (`public/js/restream-hold.js`):
"Your places show 'Back in a moment' for up to 4 more minutes", with **End now**, which ends it on every place.
`GET /api/restream/hold?managed_stream_id=N` answers `{ held, minutes_left, since }` (`minutes_left` null when the
person's minutes could not be read there; `held: false` when OBS came back while OpenRestream was read, or the minutes
are over); `POST /api/restream/hold/end { managed_stream_id }` ends it (`ended: false` when nothing was held any more:
the tab then says so, not "Ended"; 502 when OpenRestream was not reached). Only the person's own slot is found. The tab
asks again every 30 s while the Restreams fold is open and the page in view, held or not, and at once when the fold is
opened, so a loss after the panel was opened gets its line without a reload.

So far only OBS (RTMP) streams are held; the studio, phones, WHIP and JSMPEG end their session on a loss as before. The
minutes and the card's two colours are set on OpenRestream's stream page for now.

### Moving everybody over

OpenRestream's `scripts/migrate-from-live.js` copies the destinations; Live's half is
`server/openre/move.js`. The owner runs the check before the switch with
`POST /api/admin/openre/move-check` (`{}` is a dry run, `{ "apply": true }` moves): for every person with
destinations it compares Live's rows with OpenRestream's field by field and answers numbers and user ids
only. The same and not live: `restream_by = 'openre'`. Different: kept on `live` and listed by id, with
the names of the fields that differed (`restream_moves`). Live now: left for the next run. While a
person is moved, `/api/restream/*` waits and a move waits for the requests in flight, and a stream that
starts waits for its owner's move, so a change lands on one side only and is never lost.

The first three streams of each moved person are watched: 90 s after the feed, every destination Live
would have started (on, auto start, a key, not paused) must be live there, a linked YouTube place with
its broadcast. If one is not, the person goes
back by themselves: the feed stops and Live restreams from its kept rows at once. `GET
/api/admin/openre/status` → `moves` lists who is kept, watched and back, and why. A person who went back
is moved again only by hand.

### One chat and your accounts

Under the places in the Go live panel's Restreams fold there is one more part, closed to one line until
it is opened. It is there only while OpenRestream has the accounts on, and each switch in it only while its own
server has it on. With them off, the tab is the same as before, pixel for pixel. Opened, it has, in this order:
the accounts, One chat everywhere, One title everywhere and Ban once ("Post when I go live" is its own row after it).

- **One chat everywhere** reads and saves Chat's `/api/chat/one-chat` (`CHAT_OPENRE_OUT` on Chat). It has
  the streamer's switch, whether anons count, and where it writes now: the connected accounts that may
  post in chat. Chat's settings panel has "Keep mine on OpenVibe" (`/api/chat/one-chat/keep-mine`) while
  Chat has it on.
- **Your accounts** reads `GET /api/restream/accounts` (`server/openre/accounts.js`). Live's server asks
  OpenRestream's `GET /api/v1/accounts` in the person's name (`OPENRE_ACCOUNTS` there; a 404 or no answer
  means no part). Each of Twitch, Kick and YouTube is connected, "connect again" with OpenRestream's reason,
  or has a Connect link. The link goes to OpenRestream's `/accounts/<platform>/connect?for=…` and comes back to
  `/broadcast?restreams=accounts`, which opens this part. It asks for what is switched on, never more: `video`
  always, `chat` while One chat everywhere is on, `channel` while One title everywhere is on and `moderate`
  while Ban once is on (the last two on Twitch and Kick only). A connected account without the right a switch
  that is on needs says so on its row ("Connected, but it may not change your title yet") with "Connect
  again", which asks for the missing rights together with the ones it has (`can`). Nobody whose switches need
  nothing new is asked again. A platform Live already has a connection for counts as connected, so nobody is
  asked twice. While this browser is live, the link opens a new tab so the stream goes on.
  **Disconnect** asks one question first, saying what stops, then `DELETE /api/restream/accounts/:platform`
  (OpenRestream's `DELETE /api/v1/accounts/:platform`, in the person's name) answers `{ accounts, removed }`.
  A connection only Live has is not offered a Disconnect here.
- **One title everywhere** (`GET/PUT /api/restream/one-title`, `server/openre/one-title.js`) sits beside the
  accounts while OpenRestream has it on (`OPENRE_CHANNEL_INFO` and `OPENRE_ACCOUNTS` there: its
  `GET /api/v1/categories` answers 404 while off). Each streamer switches it on (`users.one_title`, off to begin
  with). Then the title and category of a slot go to their Twitch and Kick through OpenRestream's
  `PUT /api/v1/streams/:id/channel-info`, in their name: from the Go live panel, Auto title, the API and going
  live. Only the owner's own change goes, as they wrote it (nothing added: Twitch's simulcast rules), once per
  change; going live sends again only what did not reach every platform. A slot that is not on air while another
  one is does not change the channel. The part says per platform what happened, with a "Connect again" link that
  asks for `for=…,channel`. While it is on, Live's own Keep title rests on Twitch and Kick, so a channel never
  has two writers. OpenRestream away (no answer) is not off: the switch stays and Keep title keeps resting.
- **Ban once** is Chat's `ban_once` on the same `/api/chat/one-chat` (OpenVibe.Chat's `server/chat/ban-once.js`):
  a ban or time-out in the streamer's chat here also counts on their Twitch and Kick. It is drawn only when Chat's
  answer has the field, is off to begin with, and saves in its own lane, as One chat's two switches do. A 503
  `one_chat.ban_once_off` says so and the switch is not drawn again on that page.
- **A key that comes by itself:** a destination on OpenRestream whose key the connected account gave at
  go-live (`OPENRE_ACCOUNT_KEYS`) says so on its card, and that a typed key wins. OpenRestream's
  `stream_key_note` says what the account could not do. Both fields are only in the answer when they
  say something.
- **A place without a key:** in the add form, when Twitch, Kick or YouTube is chosen and that account is connected
  there for video (state connected, `can` has `video`; a connection only Live has does not count), the key field is
  optional and says the key comes from the account by itself. Saved without one, the place is made at OpenRestream
  with no typed key, and its card says the key comes at go-live. Not connected: the form asks for the key as before,
  with Connect beside it. `POST /api/restream/destinations` refuses a Twitch, Kick or YouTube place without a key for
  a person on OpenRestream who is not connected (`code: restream.key_needed`, in plain words), and keeps
  "Stream key is required" for everybody else. Editing it, an empty key keeps it without one, so it is renamed or
  turned off even while its account needs connecting again. Its Start (and Retry) during a stream goes to
  OpenRestream, which fills the key from the account; with the account no longer giving one, the same
  `restream.key_needed` answer, and nothing starts.
- **Also in:** under One chat everywhere, while it is on, one quiet row for a Discord channel and one for a Telegram
  group of the chosen slot (OpenRestream's chat places, `/api/v1/streams/:id/chat-places`, on with its
  `OPENRE_CHAT_RELAY_OUT`; a 404 or 503 there draws no rows). Set up shows three short steps and a password field
  (Discord: the channel's webhook address; Telegram: the bot's token and the group). Save sends the secret once and
  empties the field; the row then shows the name and the secret's last 4, a switch, "Send a test line" with what came
  back, and Remove after one question. Live's server (`server/openre/chat-places.js`) asks in the person's name, for
  their own slot only, passes the secret on as pasted and keeps, answers and logs nothing of it; an API token gets 403.

| Route | Body | Answer |
|---|---|---|
| `GET /api/restream/chat-places?managed_stream_id=N` | | `{ chat_places: null }` or `{ chat_places: { places: [{ id, platform, name, on, room, hint, state, writes, message }] } }` |
| `POST /api/restream/chat-places` | `{ managed_stream_id, platform, secret, room? }` | 201 `{ place }` |
| `PATCH /api/restream/chat-places/:id` | `{ on?, secret?, room? }` | `{ place }` |
| `DELETE /api/restream/chat-places/:id` | | `{ removed: true }` |
| `POST /api/restream/chat-places/:id/test` | | `{ ok, said, place }` |

Lines from Discord and Telegram in the chat carry their mark and name, as Twitch's do (`public/js/chat.js` RELAY_BADGE).

### Post when I go live

One more quiet row after that part, closed to one line, only while OpenRestream has `OPENRE_LIVE_POST` on (a 404,
an error or no answer draws nothing). Live's server asks OpenRestream's `/api/v1/live-post` in the person's name
(`server/openre/live-post.js`) and passes on only the place, its state and handle, the switch, the words, what happens
at the end and its choices, the connect address and the last post; never a token.

| Call | Body | Answer |
| --- | --- | --- |
| `GET /api/restream/live-post` | | `{ live_post: null }` or `{ live_post: { places: [{ place, name, state, handle, on, words, at_end, at_end_choices, message, connect, last }] } }` |
| `PUT /api/restream/live-post/:place` | `{ on, words?, at_end? }` | the same as the GET, read again after the change; `{ live_post: null, saved: true }` when the change was taken but that read failed |
| `POST /api/restream/live-post/nostr` | `{ bunker: 'bunker://…' }` | the same |
| `DELETE /api/restream/live-post/:place` | | the same: OpenRestream forgets the place and signs out there (Disconnect) |

A change OpenRestream took stands even when the read after it fails: the answer is `saved: true`, never "Nothing
changed", and the page keeps the switch (or Nostr connected) as the person left it.

Opened, it says what is posted (the picture, the title or the person's words, the link), that it is once a public
stream and never for unlisted or private ones, and lets them choose the end (change the post, take it away, leave it,
as each place can). Mastodon asks for the server and Bluesky for the handle, then go to OpenRestream's
`/live-post/<place>/connect?server=` (or `?handle=`) `&next=` back to `/broadcast?restreams=post`; Nostr takes a
`bunker://` address from the person's signer. Every place is off until the person switches it on. While this browser
is live a Connect opens a new tab. A connected place has Disconnect, with one question first that says nothing more is
posted there (for Nostr, the person also removes OpenVibe from their signer). A refusal is said in plain words (409 connect it first, 404 off, 502 away: nothing
changed); an API token reads nothing and changes nothing.

## Your page there

`server/profiles-elsewhere/` keeps your page on another site in step with what you set on OpenVibe.Live: one small
file per site (`fields()`, `check(field, value)`, `read`, `write`) and one common part (`index.js`): Twitch, YouTube and
Kick, each with the fields below and its own screen.

What the common part promises, for every site:

- Only the owner of the stream slot reads or writes its page (403 for anybody else, staff included).
- One write at a time per account there: two slots on one account are written one after the other.
- Read, change only what differs, write everything back, read again and compare. Nothing is written when nothing
  differs. A field the site refused is an error in the site's own words. A save with a field the site cannot take before any
  call (a category it does not have) sends nothing, the other fields neither. One the site took part of (Twitch's title,
  then its description refused) keeps what stood there before each field it changed, so Take back undoes it.
- The five versions before the last changes of each field are kept in `page_elsewhere_versions` (migration 0098), so
  a change can be taken back after a restart too. They are the slot owner's rows: they are in the person's export and
  are erased with the account (`server/auth/account-data.js` finds them by `user_id`). Take back writes a kept version
  as it was. They are filed by page: one Twitch or Kick channel, one YouTube broadcast.
- A save and a take-back name the page they were shown (`page_ref` from the GET). The YouTube page is the live or
  next broadcast, so it can be another one by then: without `page_ref`, or once that broadcast is gone, the answer is
  409 `code: page-moved` and nothing is written over the next broadcast; the screen then shows the one there now.
- At most one save a minute per account (429 with `retry_after`). Keep title (below) is outside that count.
- Tokens never leave the server: answers carry only the fields, and an error that would name a token has it cut out.
- A description is only what the slot's owner typed (`ownerTypedOnly`): staff and the title mirror never write one.

The routes (off unless `LIVE_PAGES_ELSEWHERE=1`; they answer 404 otherwise):

| Call | Body | Answer |
| --- | --- | --- |
| `GET /api/streams/managed/:id/elsewhere/:site` | | `{ site, fields, page, page_ref, versions }` (`page`: only the fields that site has; `page_ref`: which page it is; `versions`: how many are kept for it, per field) |
| `PUT /api/streams/managed/:id/elsewhere/:site` | `{ name?, description?, category?, page_ref }` | `{ changed, page }`, or `{ error, problems }` (400), `{ error, needs_scope, relink_url }` (403), `{ error, code: 'page-moved' }` (409), `{ error, refused }` (422), `retry_after` (429) |
| `POST /api/streams/managed/:id/elsewhere/:site/take-back` | `{ field, page_ref }` | `{ changed, page }`, or 409 when there is nothing to take back or the page is another one |
| `POST /api/streams/managed/:id/elsewhere/:site/check` | `{ field, value }` | `{ problems }`: that site's rules as you type; nothing is read or sent anywhere |

`:site` is `twitch`, `youtube` or `kick`. Each uses the account linked to the slot's destination
(`restream_destinations.connection_id`), its token refreshed the way `platform-oauth.js` refreshes it for going live.

### The screen

In the Go live screen, Twitch, YouTube and Kick open an OpenVibe sheet from their destination card, when the destination
has a linked account (`public/js/page-there.js`, `public/css/features/page-there.css`):
**Your Twitch page**, **Your YouTube broadcast**, **Your Kick channel** (`page_there` on the destination,
`ovPageThere.openSite`). It shows only the fields that site has (`fields()`), each with its count against the site's
limit and its problems in plain words as you type (the same `/check`), Save (only what changed) and Take back for a
field once a save has kept its version. A field whose permission the link lacks is said before anything is typed
(`missing` and `relink_url` in the GET): **Link again** asks for it, and the field stays shut until then. What the site
has no API for is one quiet line at the end (`no_api`, below). YouTube without a live or upcoming broadcast says so
and offers nothing to save.

### The title on Twitch, YouTube and Kick

A destination linked to an account has **Keep title** in its edit form (`keep_title`, off to begin with). With it on,
every title the streamer saves on the slot (Go live page, slot settings, Auto title, both v1 and v2) is sent to that
site too, each site on its own. Only the slot owner's own titles: staff who edit someone's slot change it on OpenVibe
only, never on the streamer's account there (the page editor refuses them too). Each site on its own: what it answered is said on that destination's row (`page_error`, empty when it took it), and one
site failing stops no other.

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

## Everybody plays: a poll every chat can vote in

Off unless `LIVE_POLLS=1` (with OpenRestream configured and `OPENRE_POLLS=on` there), and for each stream off until its
streamer switches on **Ask everybody** (Go live, Stream settings; `managed_streams.everybody_plays`). Then the live
controls have an **Ask everybody** button: a question, 2 to 5 answers, 1, 2 or 5 minutes. One poll runs at a time.

OpenRestream keeps the poll and counts it (its `server/polls.js`): on Twitch and Kick people type `1`, `!1`, the
answer's words or an emote; on OpenVibe they press an answer under the player. Each person counts once, and a new vote
replaces their old one until the end. Live keeps no poll and no vote (`server/polls/routes.js`): it starts and ends the
poll in the streamer's name and passes on a signed-in person's vote as theirs. The page gets the counts only, never a
name; the result stays under the player for a minute.

An anon votes too, once OpenRestream counts anons (OpenRestream#702): Live names them as `anon:<opaque>`, an HMAC with
the server's secret over the poll's id and the address Express reads behind Cloudflare and nginx (`req.ip`, trust
proxy), so one connection is one vote, nothing about the address leaves Live, and two polls cannot be tied together.
Live does not assume OpenRestream has that change: its poll says how many of the total are anons (`anons`) only when it
counts them, so Live's poll says `anon_votes: true` then, and only then does the page give an anon the buttons. Before
that an anon reads "Sign in to vote here." with how to vote in Twitch or Kick chat, and one that votes anyway through
the API is told "Sign in to vote here for now." Signed-in and chat votes are the same either way. Nobody banned from
the stream or site-wide, by account or by address (the `bans` rows chat and the page check), can vote, and one address
casts at most 20 votes a minute.

The stream's chat is told through `chat-delivery` (a system line in OpenVibe.Chat, no new grant): "📊 Which map next?
Type 1 for Dust, 2 for Inferno" when the poll starts, and "📊 Which map next? Dust wins with 3 of 5 votes." once Live
sees it ended (the streamer's End now, or any read up to ten minutes after OpenRestream's clock ran out, even once the
page no longer shows the result). Each line has its own key (`poll:<id>:start|result`), so Chat keeps it once when two
processes send it. A line counts as told only when Chat took it (or refused it for good): when chat-client gave up on
Chat, a read 30 seconds or more later sends it again, under the same key and with the same words.

**OBS overlay:** `/obs/poll/<username>[/<slot>]` (`public/obs/poll.html`; the address with Copy is in the Ask everybody
panel). A browser source, 1920 × 1080, on a transparent ground: the running poll's bars, then the result for 15 seconds,
and nothing otherwise. It enters and leaves with a short motion (a fade on Calm, none on Off; `?motion=calm|off` sets it
for OBS), takes `?theme=` and `?pos=right`, reads every 2 seconds while it shows something and every 5 otherwise, and
stops asking when polls are off on the server.

- `GET /api/polls/stream/:id` — `{ on, poll }` for whoever may see the stream (an unlisted one needs `?slot=`)
- `GET /api/polls/channel/:username` — the same for the overlay (`?slot=<id or name>`)
- `POST /api/polls/:pollId/votes` — `{ choice, stream }` (`?slot=` as the page), signed in or an anon (not an API token)
- `POST /api/polls/slot/:id` — `{ question, options, seconds }`, the streamer while live; `POST /api/polls/slot/:id/end`

Tests: `test/everybody-plays.test.js` (the routes over a fake OpenRestream), `test/everybody-plays-anons.test.js` (anon
voters, bans, the rate limit, the chat lines once, the overlay's read), `test/everybody-plays-chrome.test.js` (the studio
and the channel page at 390 and 1280 px, light and dark, by keyboard, with what a screen reader hears; an anon votes
once OpenRestream counts anons; channel → studio and studio → channel by SPA navigation) and
`test/poll-overlay-chrome.test.js` (the overlay at 1920 × 1080 and 1280 × 720, its motion, its 15 s and its reads).

## Captions on the other platforms

Off unless `LIVE_CAPTIONS_OUT=1` (with OpenRestream configured, and `OPENRE_CAPTIONS` on there). The final caption
lines Live's own viewers get (browser voices and server captions, with `LIVE_CAPTIONS=1`) go on to the stream's
OpenRestream session, `PUT /api/v1/sessions/:id/captions`, as the streamer (`server/openre/captions-out.js`).
OpenRestream keeps them a minute and puts them on each place whose captions are on there (Twitch and YouTube in the
video, YouTube's caption address by HTTP; OpenRestream's docs/captions.md).

- **What is sent:** `{ at, text, lang }` for each final line, once. `at` is when it was said; `lang` is the language
  the engine heard, or the channel's language when it does not say (browser voices never do). Partial lines are not
  sent.
- **When:** lines wait up to a second and go 20 at a time, one request per stream at a time. A request that fails or
  takes more than 3 seconds is not sent again, and the stream waits 5 seconds before the next one.
- **Nothing is sent** for a stream without an OpenRestream session (the feed Live hands over, or OBS through
  OpenRestream), or while the streamer has captions off in the studio: switching them off drops what waits, with any
  engine (the studio sends the stop for browser voices and on-device captions too). A stream found without a session
  is looked up again at its next line, so lines said once the session is there go out, those said while the lookup
  that found nothing still waits too: only the lines that waited for it are dropped.
- **Never in the way:** the viewers get each line before it is queued, and a slow or failing OpenRestream never
  touches the stream or Live's own captions. The words are never logged; a failure logs its status once.
- **Grant:** Live's client needs `openre.session.captions` on audience `openvibe.openre` in Network's registry. It is
  asked for here, not added by this change: without it OpenRestream answers 403 and only the log says so.

Tests: `test/captions-out.test.js` (the batches, the times and languages, no session, a session found after a miss,
the feed attaching during the lookup, captions off, browser voices switched off before their batch, a failure, a hanging OpenRestream under the broadcast
socket, and the real client against a fake OpenRestream).

### Each place's switch, in the Restream tab

For a person whose places are on OpenRestream, each place's card says "Captions: on, in English" or "Captions: off",
and its form has **Captions** (openvibe-shared's switch): "Your words show under the video there, for people who switch
captions on", the language you speak (the channel's language first), and for YouTube the optional caption address
(YouTube Studio, "POST captions to URL"). Off for every place until its person turns it on.

- **Shown only while captions are on at OpenRestream:** it answers a destination's `captions`, `captions_lang` and
  `has_captions_url` only with `OPENRE_CAPTIONS` on, so that is the one field Live reads; no change there was needed.
  `GET /api/restream/destinations` passes them on, with `captions: { lang, langs }` for the form while any place has them.
- **Saved there:** `PUT`/`POST /api/restream/destinations` take `captions` (boolean), `captions_lang` (a BCP 47 tag,
  read as OpenRestream reads it: up to three subtags such as `zh-Hant-TW`, sent in its usual form, `pt-br` as `pt-BR`;
  turned on without one, the channel's language, the one Live sends its lines in) and `captions_url` (`null` removes
  it, blank keeps it). A new place added with the switch off keeps the language and address chosen for it, still off.
  They go to OpenRestream as its fields (`server/openre/destinations.js`); the address is sealed
  there, never kept, answered or logged by Live. A place that takes none (Kick, an unknown server) is refused there
  with the reason (`400 openre.captions_not_here`), and the form says it. Anything else (Live's own restreaming, or
  captions off there) is left out, as before.
- **Not yet:** whether captions reached a place after a stream. OpenRestream's outputs say nothing of it today (its
  docs/captions.md, "Not yet"): the YouTube POST only writes a line in the place's log, the captions in the video none.

Tests: `test/openre-restream-captions.test.js` (the routes over a fake OpenRestream that answers and refuses as it
does, captions on and off there, a rename keeping `zh-Hant-TW`, a place added off with its language and address, and a
person on Live's own restreaming) and `test/restream-captions-chrome.test.js` (the cards and the form at 390 and 1280 px,
light and dark: the switch's 44 px row, no layout jump when it turns, the address never shown again; and a YouTube place
added with the switch turned on and off again, kept off with its language and address).

## Tests

- `test/openre-hold-rtmp.test.js`: the real RTMP server and a real RTMP publisher: killed without a goodbye (held, not
  ended), back within the grace and after it (a new Live stream, the same session), a goodbye, End pressed while OBS
  is away, End now (and its retry after a 503), Stop on a place, the studio after OBS, not back, a come-back during the
  tab's read, a second loss before the come-back's answer, End now still on its way when OBS comes back, a Live restart and the switch off.
- `test/restream-hold-chrome.test.js`: the held line and End now at 390 and 1280, dark and light; a loss after the
  panel opened (the fold opened, then the poll); End now answered `ended: false`.
- `test/openre-accounts.test.js`: `/api/restream/accounts` switched off, away, on, Live's own connection,
  connect addresses, a key from the account or typed, and Disconnect.
- `test/openre-one-title.test.js`: One title everywhere off there, off for the person, on (one call, as written,
  Keep title resting), the same title again, staff, going live, another slot on air, away, a refusal.
- `test/one-title-chrome.test.js`: its switch and what each platform said, in Chrome at 390 and 1280 px.
- `test/openre-live-post.test.js`: `/api/restream/live-post` off, away, on, switched, refused, Nostr, Disconnect, an API token
  and a person on Live; a change saved but not read again; a place without a key while connected, not connected,
  connected on Live only, or away, its Start during a stream, and its edit without a key.
- `test/openre-chat-places.test.js`: `/api/restream/chat-places` not there, off, away, on; another person's slot; add,
  switch, a new secret, test, remove, gone; an API token on each route; no secret answered or logged; the chat's marks.
- `test/chat-places-chrome.test.js`: "Also in" in Chrome at 390 and 1280 px, light and dark: absent while the route is
  404, the two rows, set up by keyboard, the secret gone from the page after Save, the switch, a test line, Remove,
  Telegram's group, 44 px targets on touch.
- `test/live-post-chrome.test.js`: "Post when I go live" and the key field in Chrome at 390 and 1280 px, light and
  dark: absent (the same tab) while off, the places, the switch, words and end, a switch saved but not read again,
  Connect, Nostr, Disconnect, and a keyless place, made and then edited while its account needs connecting again.
- `test/one-chat-accounts-chrome.test.js`: the part in Chrome at 390 and 1280 px, light and dark. It is
  absent and the tab is unchanged while switched off; it shows the switches, the accounts and the way back
  when on, in their order, Ban once, the rights each Connect asks for, and Disconnect. It also covers Chat's
  "Keep mine on OpenVibe".
- `test/restream-manager-lifecycle.test.js` — URL building (RTMP/RTMPS/Kick/SRT), per-transport
  output flags, 1× VBV, friendly errors, and the progress-based live ACK against a real ffmpeg.
- `test/restream-reconnect.test.js` — the reconnect decisions: which producer a start takes, fast source-change
  restarts, one output per destination, nothing left behind by a stopped start, the no-data retry.
