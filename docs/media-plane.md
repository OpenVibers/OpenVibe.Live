# The media plane: a stream goes on while Live restarts

Every deploy of Live restarts its Node process, and the mediasoup worker, a child of that process, dies with it.
On 12-28 (07:33 and 07:38 UTC) a streamer on OBS over WHIP measured it on their own machine: the picture was gone
for 5 to 8 seconds, viewers reconnected, and the recording got a seam. Until now the only answer was to restart
Live at most once in 45 minutes while anybody streams.

The media plane fixes this. The mediasoup worker runs in a process of its own, `server/media-plane/server.js`,
under a unit of its own. A Live deploy leaves that process alone, and when Live starts again it attaches to the plane
and finds its streams. The switch is `LIVE_MEDIA_PLANE`. It is off by default, and off means exactly today's path:
Live starts its own worker.

The test is `test/media-plane-restart.test.js`. A headless Chrome publishes a canvas over WHIP and watches it over
WHEP, against both processes on one machine. Live is stopped (SIGTERM, like a deploy) and started again, then killed
(SIGKILL, like a crash) and started again. In both cases:

- the publisher's connection never leaves `connected`;
- the viewer's decoded frames keep rising, with the longest gap 81 to 138 ms over eight runs (the limit is 500 ms);
- the stream comes back as it was: live, publishing, one viewer, the same stream row (number, start time, one row for
  the slot), and both DELETEs still reach their sessions;
- the recording goes on (step 2): the test's Media gets the recording's RTP with the longest gap 65 to 91 ms over five runs (the
  limit is 500 ms), in the one VOD it started in, and the recording is finished once, at the publisher's DELETE;
- the restream goes on (step 3): a fake destination (an RTMP ingest that takes only its key) gets it from the same
  FFmpeg, with the same process id before and after, no gap over 500 ms and no second publisher. Exactly one FFmpeg
  pushes to it afterwards, and none once the stream ends. While Live is down, the plane lists that FFmpeg as `sending`;
- the browser studio and the site's player go on (step 4): a studio page sends a canvas over `/ws/broadcast` and a
  player page watches it, both with Live's own mediasoup-client. After the restart each takes its transport back with
  its key. The player's decoded frames and the studio's sent frames have no gap over 500 ms, the studio's connection
  never leaves `connected`, the producer and the consumer are the same, the viewer count is still 1, and the stream
  keeps its number, its start time and its one row. Before the pages come back, another socket asks for their
  transports with a wrong key, with no key, and with the studio's key on a viewer socket: it gets nothing each time;
- thumbnails, AI frames and speech go on (step 5, in `test/media-plane-stills-restart.test.js`, which needs ffmpeg): a run publishes a
  picture and a tone, starts the stream's speech capture and takes a thumbnail and an AI frame, then restarts Live ten times (SIGTERM and SIGKILL in turn).
  While each Live is down the plane holds as many consumers and this machine runs as many ffmpeg as after none (3 and
  1: the viewer, the speech capture and the held still; the speech capture's ffmpeg). The speech capture is the same
  ffmpeg throughout, its 5 s segments are numbered on without a hole, as many as the time says, and the tick after
  each start finds it running. After each start a thumbnail and an AI frame are taken within 10 s (6.8 to 7.1 s over three runs: two
  ffmpeg probes, the same as before a restart).

`test/media-plane-take-back-chrome.test.js` drives the take-back in real Chrome with the page code itself: the site's
player (`stream-player.js`) and the studio's `_sfuTakeBackOnReconnect` (`broadcast.js`). Kept, neither builds anything
again; refused, or the ask could not be sent, each builds again at once. The server answers `ok: false` for a
transport with no consumer left (below).

With the switch off, the same run shows today's behaviour: the picture and the recording stop for 7 to 14 s and the
publisher loses its session and the restream's FFmpeg ends with Live. The same file checks the recorder without processes: on a plane from before step 2 it
makes no Media VOD for a WebRTC stream; on a plane that carries plain RTP, Live's shutdown leaves the recording
running and the next Live takes it back. It checks the restreams the same way (below).

`test/media-plane-restream.test.js` needs neither a browser nor mediasoup's worker, so it runs wherever ffmpeg is
installed. A real plane runs a real FFmpeg pushing to the fake destination. Live lets go of the plane and then vanishes
without a word. The FFmpeg goes on with the same pid (longest gap 35 to 38 ms over three runs), and the next Live
finds it, sending. Live stops it and hears it end. One that ends while no Live is attached is listed with its exit code
until Live closes it. The stream key is in nothing the plane prints or answers. Then the plane is killed (SIGKILL)
while its FFmpeg pushes: that FFmpeg is gone within 0 to 1 ms by itself, and the destination's publish slot is free.

## What holds state today

All of it is inside the Live process:

| State | Where | Dies with a Live restart |
|---|---|---|
| mediasoup worker, one router per stream (`stream-<id>`) | `webrtc-sfu.js` (`worker`, `rooms`) | yes: the worker is Live's child process |
| WHIP ingest: its WebRTC transport, its producers, the session (resource id, stream, ticket) | `whip-handler.js` `sessions` + the room | yes |
| WHEP viewers: a transport and consumers per viewer | `whep-handler.js` `sessions` + the room | yes |
| Site viewers (`/ws/broadcast`): recv transports and consumers | `broadcast-server.js` + the room | yes (the WebSocket too); on the plane, no since step 4 |
| Browser studio: send transport and producers | `broadcast-server.js` + the room | yes (the WebSocket too); on the plane, no since step 4 |
| Recording: PlainRTP consumers sending to Media's ffmpeg on 127.0.0.1:12000-12199 | `recorder.js` `activeRecordings` | yes: Media's ffmpeg gets nothing, so the recording has a seam |
| Restreams: an ffmpeg child per destination, fed by PlainRTP consumers | `restream-manager.js` | yes: the children are in Live's cgroup (WebRTC sources: no longer on a step-3 plane) |
| Live thumbnails, AI frames, speech capture: PlainRTP consumers, and the speech capture's ffmpeg | `live-thumbs.js`, `ai/stream-vision.js`, `ai/stream-audio.js` | yes; on the plane, no since step 5 |
| The stream row (`streams.is_live`, heartbeat), agent stream state, curtains | PostgreSQL | no |
| Chat | OpenVibe.Chat, its own process | no: a Live restart touches no chat socket |

The database already outlives a restart. The boot refreshes every live stream's heartbeat (index.js, step 4e), so a
publisher has five minutes to come back. What does not outlive a restart is the media and the sessions on top of it.

## The cut

**Media plane** (`openvibe-live-media.service`, `node server/media-plane/server.js`) holds:

- the mediasoup worker and every router, transport, producer and consumer;
- each object's `appData`, which is where Live writes what it needs to find the object again: the room id on a
  router, and the peer id on a transport. A WHIP transport also carries its session (stream, resource id, user,
  agent stream, ticket) and a WHEP transport its viewer session;
- since step 3, the FFmpeg of each restream from a WebRTC source, with its plain consumers (below);
- since step 5, one held video consumer per stream for thumbnails and AI frames, and the speech capture's FFmpeg
  with its plain consumer (below).

The plane knows nothing about streams, users or the database. It does what Live asks and remembers what Live wrote.

**Live** (`openvibe-live.service`) keeps everything else: HTTP (WHIP and WHEP signalling, auth, tickets, CORS), the
database, the decisions (admitting an offer, the ICE grace, the sender-gone check, ending a stream), the
heartbeat, the recorder, restreams, chat delivery, the site.

The plane carries a narrow interface. In `server/media-plane/client.js`, Live gets stand-ins with the same shape as
mediasoup's worker, router, transport, producer and consumer. Each call (`createRouter`, `createWebRtcTransport`,
`connect`, `produce`, `consume`, `pause`, `resume`, `requestKeyFrame`, `getStats`, `enableTraceEvent`, `close`) goes
to the plane. Each event (ICE and DTLS state, `transportclose`, `producerclose`, `routerclose`, `close`, RTP
`trace`) comes back from it. `webrtc-sfu.js`, `whip-handler.js` and `whep-handler.js` therefore run unchanged on top
of the plane. The only additions:

- `webrtc-sfu.js` attaches at `init()` instead of starting a worker.
- After the attach it builds its rooms from the plane's list (`_adoptPlane`).
- At shutdown it lets go of the plane (`closeAll()` closes the socket, not the objects).
- WHIP and WHEP put their session into the transport's `appData`. After an attach they rebuild their `sessions` from
  it (`adoptPlaneSessions`).

## The calls between them

- A **unix socket**, never a network port: `LIVE_MEDIA_PLANE_SOCKET`, by default `<DATA_DIR>/media-plane.sock`, and
  `/run/openvibe-live-media/plane.sock` in production. The plane makes it mode 0600 for the service user.
- A **secret** from the env file: `LIVE_MEDIA_PLANE_SECRET`, at least 32 characters, the same line read by both
  units. The first line a client sends must be `hello` with the secret. The plane compares hashes in constant time
  and closes a connection with a wrong secret, or with anything before the hello, without answering. It also closes
  one that sends 4 KB without a newline before its hello.
- **The wire** is one JSON object per line:
  - Live sends `{id, m, a}` and gets back `{id, r}` or `{id, e}`.
  - The plane sends events as `{ev, id, …}`.
  - The methods are `make` (router, WebRTC or plain RTP transport, producer, consumer), `call` (an allowlist per
    object kind: nothing else on a mediasoup object can be reached), `tag` (add to an object's `appData`),
    `state` (every object, parents first) and since step 3 `spawn` (a restream's FFmpeg). Step 3b's `relay` is gone:
    the plane takes no such call.
  - The hello's answer says what the plane carries beyond WHIP and WHEP: `can: ['plain']` since step 2,
    `can: ['plain', 'restream']` since step 3, `can: ['plain', 'restream', 'broadcast']` since step 4,
    and `stills` and `capture` as well since step 5. The word step 3b added has left the list: a plane or a Live of an
    earlier release reads the others as before, and an earlier Live sees no relay on the plane and asks it for none.
    A plane without `plain` is a step-1 plane, and Live asks it for no plain transport. A plane without `restream`
    runs no FFmpeg: Live runs it itself, as before step 3. A plane without `broadcast` gets no tagged `/ws/broadcast`
    transport: the studio and the player reconnect as today. A plane without `stills` holds no consumer for the thumbnails and AI frames, and one without
    `capture` runs no speech capture: Live does both as before step 5. The plane's journal line
    `Live attached (protocol 1, can: …)` shows the list.
- **One Live at a time.** A newer hello takes over and closes the older connection. During a restart that is the
  new Live taking over from the one draining. Events go to the attached Live only. While none is attached they are
  not kept: `state` says where everything stands.
- **A look** is the other first line a client may send: `look` with the secret. The plane answers once and closes the
  connection; the attached Live stays attached. The answer is numbers only: `protocol`, `release` (the name of the
  release directory the plane runs from, or its commit), `startedAt`, `can`, `attached` (a Live is attached), `rooms`,
  `held` (routers, transports, producers, consumers, ffmpeg processes), `sending` and `idle`
  (no transport, no process: nobody is on the plane). No id, tag, address, stream key or token.
  `scripts/media-plane-look.js` prints it (below). The hello's answer carries `release` too, and Live's journal line
  `media plane attached (release …, …)` shows it.

## Restarts, crashes and versions

**Live restarts (a deploy).** SIGTERM runs Live's shutdown. Its `webrtcSFU.closeAll()` closes the socket and
nothing in the plane. The publisher's RTP keeps going to the plane's ports, and the plane keeps forwarding it to the
WHEP viewers, so nobody notices. The new Live boots:

1. It refreshes the heartbeats.
2. It attaches.
3. It asks `state` and rebuilds each room from its router's `roomId`.
4. It keeps the WHIP and WHEP transports, the recorder's plain transports and the tagged `/ws/broadcast` transports
   of the browser studio and the site's player (step 4, below), and closes every other one.
5. It rebuilds the WHIP and WHEP sessions. Each WHIP session is watched again, ICE grace included (a transport that
   is `disconnected` gets its 15 s again), and its heartbeat restarts.
6. It rebuilds the recordings (`recorder.adoptPlaneRecordings`), so the boot's reconcile finds the stream recording
   and starts no second VOD.
7. It rebuilds the restreams (`restreamManager.adoptPlaneRestreams`), so the boot's resume finds each one running
   and starts no second FFmpeg.
8. It takes back each stream's held still consumer and the speech captures (`streamAudio.adoptPlaneCaptures`), so
   the timeline's next tick finds each capture running and starts no second FFmpeg (step 5, below).

A process (an FFmpeg, a speech capture) from the plane's list is held until Live watches it: an end the plane reports while the
next Live is still inside `_adoptPlane` is kept and given to Live's listeners then (`release()`), so the restart rules
see it. Before, that end reached a stand-in nobody listened to, and the session stayed live on a dead FFmpeg until the
stream ended (review of #2126). The list's stand-ins are built as the answer arrives, so an event right behind it on the
wire is not lost either.

Steps 6 and 7 read the stream and the restream's destination. **A read that fails (a
database hiccup) is not an answer** (`server/media-plane/ask-again.js`, review of #2133). The FFmpeg or the
recording goes on untouched, and the read is tried again after 1 s, 2 s, 4 s, then every 5 s, until the database
answers. Then the usual rules decide. The attach does not wait for these retries. Meanwhile:
- a recording counts as the stream's recording (no second VOD, the Clip button works);
- a start for that restream (the boot's resume, a Retry) waits and starts no second one;
- a stop (the stream ends, Stop is pressed) is an answer and stops it at once.

The journal gets two lines per object: `no answer from the database at the attach (…)` and `the database answered after
N s`. The plane reads its own release (`planeRelease`) with git in the background, so its start never waits for git.

The stream stays live in the database, so its page, its viewer count and its agent-stream state are as before. The
publisher's PATCH and DELETE reach their session again. While Live is down (a second or two), a WHIP POST gets
nginx's queue on the systemd socket, as today.

**Live crashes (SIGKILL, OOM).** The same: the plane sees its socket close and keeps everything.

**The plane restarts or crashes.** Every connection it carried is gone, as with a restart of Live with the switch off.
Live sees its socket close and does not wait for the plane (below, "When the plane is away"): new streams start on
Live's own worker at once, and the plane's streams come back the way they come back after a restart of Live, onto that
worker. Live asks the plane again every 2 s. If the worker dies inside a running plane, the plane exits 1 and systemd
starts a fresh one.

**One side is a version behind.** The wire has a version, `PROTOCOL` in `client.js`, sent in the hello. A Live and a
plane that differ refuse each other: new streams run on Live's own worker and `/api/ready` reports `media_plane`
degraded (`away: version`). Within one protocol
version they mix freely: the plane is mediasoup plus a generic proxy, and all stream logic is Live's. So nearly every
Live deploy needs no plane change. A change that needs one (a new method, a new event) adds to the protocol in a
backward-compatible way where it can, and bumps `PROTOCOL` only when it cannot. A bump then waits for a plane
upgrade (below).

A Live and a plane of neighbouring releases work together for one release at least. Step 3b renamed what a restream's
`spawn` names: a plane before it took a path (`bin`), one since takes a name (`program`). So Live sends both, and a
plane that knows `program` ignores `bin`; a plane given only `bin` (an older Live) runs its own ffmpeg for it, the
OpenSSL one when the path is not plain `ffmpeg`, and never the path itself. `bin` goes one release after every plane
knows `program`.

**Live starts with the switch on and no plane** (not started, a version that refuses, no secret): Live starts its own
worker and new streams go to it at once (below). It asks the plane again every 2 s; without a secret it says so once
and does not ask again.

## Upgrading the plane itself

The plane's code is small and changes rarely, and so does mediasoup. A plane restart drops every WebRTC connection,
so it is done **only when nobody is on the plane**. The plane runs from a pinned release directory of its own,
`/opt/openvibe.live/media-plane`, a link to one of `/opt/openvibe.live/releases/`, never from `current`: a Live deploy
switches `current` and prunes old releases, and never changes the plane's code under it. The link is moved only
when the plane holds nobody.

The look runs as the service user, which owns the socket, with Live's env file read as the units read it
(`systemd-run --wait` hands back the script's exit code):

```
look() { sudo systemd-run --quiet --pipe --wait --collect --uid=ubuntu --gid=ubuntu \
    -p EnvironmentFile=/etc/openvibe/live.env -p Environment=PATH=/usr/local/bin:/usr/bin:/bin \
    /usr/bin/env node /opt/openvibe.live/media-plane/scripts/media-plane-look.js "$@"; }
look            # release, protocol, can, Live attached, what it holds
```

The update, in this order:

1. Pick the release: `NEW=/opt/openvibe.live/releases/<time>-<sha>` (normally the one `current` points at:
   `NEW=$(readlink -f /opt/openvibe.live/current)`). Its `server/media-plane/client.js` must have the same `PROTOCOL`
   as the running Live, or Live will refuse the new plane (`grep -m1 PROTOCOL "$NEW/server/media-plane/client.js"`).
2. Wait until nobody is on the plane: `until look --idle; do sleep 30; done`. `--idle` exits 0 only when the plane
   holds no transport and no ffmpeg, 1 while somebody is on it, 2 when no plane answers. A plane from before
   the look closes the connection unanswered (2): for that one update, wait until
   `curl -s https://openvibe.live/api/streams/live` lists no stream and the plane's journal says `holding 0 object(s)`.
3. Move the link and restart, in one go so nobody slips in between:
   `look --idle && sudo ln -sfn "$NEW" /opt/openvibe.live/media-plane && sudo systemctl restart openvibe-live-media`.
4. Check: `look` shows the new release and `Live attached: yes` within a few seconds (Live attaches again by itself
   within 2 s), and `/api/ready` reports `media_plane` ok with `attached: true`.

A stream that starts in the second of step 3 starts on Live's own worker and stays there until it ends (When the plane
is away). Going back is the
same sequence with the old release. `ovhost` should do this as `ovhost restart live-media --wait-idle`, the same idle
wait as `deploy live --wait-idle` (an OpenVibe.Host change, see the next steps), and must not prune the release the
link points at.

## Ports and memory

- **RTP/ICE:** the same `MEDIASOUP_MIN_PORT`-`MEDIASOUP_MAX_PORT` range (UDP and TCP) and the same
  `MEDIASOUP_LISTEN_IP` and `MEDIASOUP_ANNOUNCED_IP` as today. With the switch on, the range is split in two halves:
  the plane binds the lower half, and Live's own worker, when it runs (the plane away, or draining), the upper half
  (`config.mediasoup.splitPorts()`). The two never take each other's ports, and the firewall does not change. Each half
  holds half as many connections, so a range that is full today gets wider first. A plane from before the split binds
  the whole range; mediasoup then skips a port Live's worker holds. With the switch off, Live's worker has the whole
  range, as today.
- **Control:** the unix socket only. Nothing new on the network.
- **Memory**, measured idle on this machine: the plane's Node process is about 75 MB and the worker 10 MB. Per
  connection the cost is mediasoup's, as today, only in the other process. Live saves the worker it no longer starts.

## The recorder (step 2)

A WebRTC recording is two plain RTP consumers, one for the picture and one for the sound, sending to the ports
Media's ffmpeg listens on (127.0.0.1:12000-12199). With the switch on they are made in the plane:

- **At the start** each plain transport's `appData.recording` carries the recording: stream, VOD, part, mode, title,
  kind, producer and keyframe interval. Once the part sends, its start time is tagged on as `appData.mediaStartedAt`
  (time 0 of the VOD, which live clips measure from).
- **At Live's shutdown** `recorder.stopAll()` leaves a part the plane carries alone: nothing is stopped, and Media
  is not told to finish. The plane keeps sending.
- **At the next Live's attach** each recording is rebuilt from its tags. Per stream the newest part still sending
  goes on, with its keyframe requests and its watch for a late camera or microphone. A part that never began
  sending (Live stopped in the middle of a start or a roll) is dropped, as a failed start is. Any other part, or one
  whose stream is no longer live, is finished in Media.
- **The plane restarts.** Its plain transports are gone. Media notices the silence, and the recorder's check against
  Media (`checkActiveRecordings`) finishes the part and starts the next one, as after a Media restart.

A plane from before step 2 says no `plain` in its hello. Live then starts no server recording for a WebRTC stream,
so no Media VOD is made that would get nothing. A browser studio's fallback recorder starts after about 24 s; a WHIP
stream has no replay.

Step 2 also fixed a step-1 fault: mediasoup gives an RTP packet's size as a BigInt, which JSON cannot carry, so no
RTP trace event ever left the plane. The recorder needs those events to know that a producer really sends.

After an attach each carried source gets its evidence again (`webrtcSFU.adoptSourceEvidence`). Without it, step 2's
carried sources were bare `{id, peerId, transportId}` and never satisfied `producerEvidenceCurrent`. The producer
watch then took a healthy recording for one that had lost its track, and a second track on the same transport could
start a needless extra part.

## Restreams (step 3)

A restream from a WebRTC source (WHIP, the browser studio) is two plain RTP consumers feeding an FFmpeg that encodes
for Twitch, YouTube, Kick or a custom RTMP(S)/SRT address. On a plane whose hello says `restream`, both are in the plane:

- **At the start** Live makes the consumers as before, each transport tagged `appData.restream` (stream, destination,
  kind). It builds FFmpeg's arguments as before and asks the plane to `spawn` them, naming the program: `ffmpeg`, or
  `ffmpeg-openssl` for RTMPS. The plane finds its path in its own settings (`ffmpeg` on its `PATH`; the OpenSSL one at
  `RESTREAM_OPENSSL_FFMPEG`, else `<DATA_DIR>/bin/ffmpeg`, else system ffmpeg). No path from Live is ever run, not
  even one that ends in `ffmpeg`. The SDP goes along as text: the
  plane writes it (mode 0600) in its own `/tmp`, at the place of `{sdp}` in the arguments, and removes it when
  FFmpeg ends. The process is tagged with what the next Live needs: stream, destination, platform, producers,
  transports and whether it has sound.
- **While Live runs** it gets a stand-in shaped like a child process: the pid, FFmpeg's progress (the live signal)
  and stderr, the exit with its code or signal, and `kill()`. So the restream code is unchanged, and so are the restart
  rules after a real failure: an FFmpeg that fails is restarted with the same back-off, rapid-crash rule and circuit
  breaker as today. A kill Live asks for while the plane's socket is down (a stop, the acknowledgement timeout, a
  restart's stop of the old run) is written down and sent at the next attach; before, only a stop was, so a run that
  never acknowledged was never killed, and a restart could wait forever on an old run that kept pushing.
- **The plane's list** gives each FFmpeg's pid, its state (`started`, `sending` from its first progress with a frame,
  `ended` with `exitCode` or `signalCode`), its start times and its tag. An ended one stays listed until Live closes it.
- **At Live's shutdown** `restreamManager.stopAll()` leaves a run the plane carries alone (only Live's timers stop).
  A restream from RTMP or JSMPEG still ends with Live: its input is inside Live.
- **At the next Live's attach** each FFmpeg is a session again, `live` if it sends, with its source check and its
  producer watch. It is stopped instead if its destination was turned off or deleted meanwhile, or if its stream is
  no longer live. One that ended while Live was away goes through the exit path, so today's restart rules decide
  what comes next. A plain transport that no FFmpeg reads any more is closed. If the plane restarted, its FFmpeg are
  gone with it (the unit's cgroup). Live counts them as ended, and the streams they belonged to have ended as well
  (their WHIP sessions were in the plane).

**Stream keys.** The destination's address and key are only in FFmpeg's arguments, as today. They are never in a log
line (Live masks its `Spawning FFmpeg` line, and the plane logs only `ffmpeg <pid> started (stream N to destination
M)`), a tag, the hello or the list. FFmpeg's stderr is masked by the plane before it goes to Live, and again by
Live before any log. The socket stays the unix socket of the service user, with the secret. As today, the key is on
FFmpeg's command line, which a process list on the host shows to whoever may see that user's processes: FFmpeg has
no other way to take an output address. Both tests check that the key is in nothing the plane printed or answered.

A plane from before step 3 says no `restream`. Live then runs FFmpeg itself, on the plane's plain consumers, which it
does not tag. Both close at a Live restart, as in step 2.

## The site's player and the browser studio (step 4)

Both talk to Live over `/ws/broadcast`, a WebSocket into Live that closes with it. Their media does not: it goes to
the plane. So the transports stay, and each page takes its own back after its socket reconnects.

- **The tag.** With the switch on and a plane that says `broadcast`, the viewer's receive transport and the studio's
  send transport get `appData.broadcast`: the role (`viewer` or `studio`) and the SHA-256 of a random key
  (`webrtc-sfu.js` `holdTag`). The key goes to that page alone, in `sfu-viewer-transport-created` or
  `sfu-transport-created` (`resumeKey`). The plane keeps only the hash.
- **At the next Live's attach** each tagged transport, with its consumers or producers, waits under a peer id of its
  own (`_holdForClaim`). One nobody takes back in `LIVE_MEDIA_PLANE_CLAIM_MS` (30 s by default) is closed: a viewer who
  left during the restart, or a studio that closed. One the plane closes during the wait is let go at once. Either way
  its producers and consumers leave the room, a studio's viewers hear "the source is gone", and a room left with
  nothing in it closes its router (`_releaseHeld`).
- **The take-back.** On the new socket's `welcome`, a player whose transport is still `connected` sends
  `sfu-viewer-resume {transportId, key}`, and the studio sends `sfu-resume {transportId, key}`
  (`stream-player.js` `_takeBackSfuViewer`, `broadcast.js` `_sfuTakeBackOnReconnect`). Live gives the transport back
  only for the same stream, the same role and the right key (`claimTransport`, compared in constant time), and only
  once. It moves to the new socket's peer id, here and in the plane's tag, so a second restart works the same.
  A viewer's transport that has no consumer left (its producer went while Live was away) is closed and answered
  `ok: false`: it would show nothing. A page that wakes while its socket is dead leaves such a transport to this ask
  and sends no watch beside it (`OVWake.wakeAction` `take-back`, 12-30).
- **The count.** While a player's transport is held, that player counts as watching by the same test as a player on
  its socket (`heldViewers`, `_sfuViewerWatching`): the transport open, DTLS connected, ICE connected or completed, and an
  open consumer on it. From the new Live's first answer, the channel page, `/api/streams` and the studio say the same
  number as before the restart, never 0 on the way. A page that joins before it takes its transport back is not counted
  twice; one that never comes back leaves the count when its transport is let go (`held-released`). A held player whose
  ICE or DTLS drops, or whose consumer closes, leaves the count at that moment and comes back when they do; each such
  change sends the count again (`held-changed`).
- **The answer** is `sfu-viewer-resumed` or `sfu-resumed`, `{ ok }`. With `ok: true` nothing is made again: the picture
  never stops, no spinner shows, the player keeps its consumer and is counted once, and the studio keeps its
  producers (viewers stay on them). With `ok: false` (the plane no longer holds it, the key is wrong, no consumer is
  left, the switch is off) the answer says nothing more, and the page does what it does today, at once: the player
  watches again, the studio produces again. A take-back the page cannot send (its new socket is backed up or
  closing) is the same: no answer will come, so it watches or produces again at once.
- **The stream** is a row in the database and was never touched: same number, same start time, no new row, so no
  second live line in chat and no second go-live notice. The grace that ends a stream without a publisher runs in
  Live only while a studio socket is gone from a running Live; the new Live starts none for a studio that comes back,
  the boot refreshes the heartbeats, and the studio's producers, still sending in the plane, count as a live feed.

With the switch off, or on an older plane, no transport is tagged, no key goes to a page, the pages never ask, and
everything is as before: the transports die with Live and both pages build new ones.

## Thumbnails, AI frames and speech (step 5)

All three read the stream from plain RTP consumers. On a plane whose hello says `stills` and `capture`:

- **Thumbnails and AI frames** share one plain video consumer per stream in the plane, tagged `appData.still` with
  its port pair (`webrtc-sfu.js` `borrowStill`). It stays paused between grabs. A grab borrows it (one at a time per
  stream), resumes it with the same keyframe asks a fresh consumer gets, runs its ffmpeg as before and pauses it
  again; a grab that fails closes it, and the next makes a fresh one. The AI frame's permission checks run before the
  resume, as they ran before its consumer was made. The ffmpeg of a grab is still Live's, short (16 s at most) and
  ends with Live's unit.
- **The speech capture** (the timeline's continuous capture) is a plain audio consumer, tagged `appData.capture`, and
  its ffmpeg runs in the plane like a restream's (`spawn`), writing its segments to `<DATA_DIR>/asr/<stream>` as
  before. The process is tagged with what the next Live needs to number on: its first segment, its start and the
  runs before it.
- **While no Live is attached** nobody reads the speech segments, so the plane keeps the newest `AI_HEAR_MAX_SPOOL`
  (40 by default, from the same env file) and the one being written, checking every 5 s, as Live drops the oldest
  past that cap when it reads them. A Live away for days no longer fills the disk (about 115 MB an hour a stream).
- **At Live's shutdown** the speech capture is left running (`stopAllCaptures`); every other capture stops as today.
- **At the next Live's attach** the still consumer is the stream's again (paused, if Live stopped in the middle of a
  grab), and each running speech capture is this Live's again (`adoptPlaneCaptures`): no segment is dropped as an old
  run's, and the next tick starts no second ffmpeg. One that ended meanwhile is closed, and the next tick starts
  another that numbers on. A still or capture transport nothing reads is closed.

So a thumbnail or an AI frame waits while Live is away and is back as soon as Live is (the first grab after a start
took 6.8 to 7.1 s in the test, all of it ffmpeg's probing). The speech capture does not stop at all.

A plane from before step 5 says neither: every grab makes its own consumer and the speech capture runs in Live, as
before, and both close at a Live restart. The one-shot sound grab of an AI viewer's look (`captureAudioChunk`) stays
in Live on either plane: it is short, and whoever asked for it is gone with the Live that asked.

## RTMP and JSMPEG ingest

Neither goes through mediasoup, so the plane does not carry them, with the switch on or off.

- **RTMP (OBS over RTMP).** node-media-server listens on 1935 inside Live. A restart closes the encoder's TCP
  connection, and with it Live's HTTP-FLV output, which Media's recording, the thumbnails, the AI frames, the speech
  capture and RTMP restreams read. OBS reconnects by itself (its "automatically reconnect", on by default) and Live
  carries the stream on as the same stream for 90 s (`RTMP_RESUME_GRACE_MS`): the same row, number and start time.
  What is lost is the picture for the time OBS takes to come back (a few seconds), viewers' players reconnect, the
  recording has a new part, and every restream from it starts again. With the RTMP door (below) OBS itself is never
  cut.
- **JSMPEG (FFmpeg over HTTP POST).** The relay (`jsmpeg-relay.js`) runs inside Live. A restart ends the publisher's
  HTTP request and every viewer's WebSocket. FFmpeg exits on the broken request, so the stream comes back only if the
  streamer's script starts it again; the viewers reconnect.

**Can they use the same way?** In shape, yes: the connection to the encoder would have to live in a process Live does
not restart, with Live attaching to it after its start, as here. But not inside this plane as it is: RTMP needs its
own TCP listener and the HTTP-FLV output its readers use, JSMPEG the relay's HTTP and WebSocket ports. Each is a
process of its own with its own socket and tags, or Live hands its listening socket to systemd (as it does for HTTP)
and keeps the sessions outside. For RTMP that is the door below; until it is switched over, the 45-minute stopgap
stays for RTMP, and it stays for JSMPEG.

### The RTMP door (OBS through OpenRestream)

`LIVE_RTMP_DOOR=1` (off by default; off, Live's RTMP server is as before and `POST /internal/openre/rtmp-key` answers
404). OpenRestream's RTMP ingest holds OBS's connection in a process an update of Live never restarts, and passes the
stream on, as it is, to Live's RTMP server on a loopback port (`LIVE_RTMP_DOOR_PORT`, 1937). The contract is
OpenRestream's `docs/rtmp-door.md` (`OPENRE_RTMP_DOOR=on` there); Live's half is `server/streaming/rtmp-door.js`:

- **The key question.** OpenRestream asks `POST /internal/openre/rtmp-key { key, address }` with its service token
  (`live.openre.feed.write`, `svc:openre` only, loopback only). Live makes the checks a publish gets: the key, a
  banned person or deleted account, a banned address (OBS's, the one OpenRestream names), a slot OpenRestream ingests
  itself. A yes is `{ stream_ref, slot_ref, user_ref, live_url, hold_s: 120, video: ["avc"] }` with `live_url`
  `rtmp://127.0.0.1:1937/live/<a one-time name>`; a no is 403, a key Live does not know 404.
- **The one-time name** stands for that key while its stream lasts and 15 minutes after. It is kept in
  `rtmp_door_names` as a SHA-256, with its slot, a SHA-256 of the key (a renewed key ends it), OBS's address and the
  stream it carried, so it survives a restart of Live. It works only on the door port and only from 127.0.0.1 (on
  1935 it is no key), and it is never in a log, an event, a page or an API answer.
- **The push** is that slot's stream like any OBS: the same checks again at each push, the same FLV path for the
  player, the thumbnails and the recorder, with OBS's address for bans, not 127.0.0.1. After a restart of Live,
  OpenRestream pushes again within a second under the same name and it is the same stream going on: the same row and
  number, the recording's next part, the same viewers (the players get the repeat `stream-live` and come back), no
  second go-live. The row is kept by the usual 5 minutes of heartbeat after a restart, longer than `hold_s`.
- **`restart_cuts`** does not count a stream that came through the door.
- **The places of a door stream** (OpenRestream's `OPENRE_RTMP_DOOR_PLACES`): the door's own session there feeds them
  from OBS, so they keep running while Live restarts, and Live does not announce its copy of the stream
  (`server/openre/live-feed.js`). Before announcing a door stream Live looks for that session
  (`GET /api/v1/sessions`, `media_info.source: 'door'`) and, if one is open, takes it as the stream's session: nothing
  is announced and no linked place gets a fresh key, so after a restart of Live nothing is announced twice. An
  announce answered `409 openre.feed_in_door` is final: no retry, one journal line
  (`… feeds its places from the RTMP door (openre.feed_in_door); Live announces no copy`), and Live looks for the
  door's session once a second for 30 s (it opens at the door worker's next beat). The Restream tab, Start and Stop
  work on that session as on Live's own. Live never holds it, and ends it in one case only: OBS leaving, or Live ending
  the stream at the door, ends it there. The one case is the way back to Live's own restreaming during a door stream
  (`server/openre/move.js`): Live ends the door's session there, which ends the places only (OBS's push to Live goes
  on). It starts its own restreams only once that session has ended, either by its `openre.session.ended` event or by
  reading the session once a second for 30 s. If the end is refused or does not come by then, Live restreams nothing of
  that stream, so no place ever gets two streams. When the door's session ends there while OBS stays connected (the
  places ended there), the `openre.session.ended` (or `failed`) event makes Live forget that session id
  (`server/openre/mirror.js`, `live-feed.js` `sessionEnded`). The Restream tab then shows no place running, and Live's
  stream goes on. With the places off there, a door stream is announced from Live as any OBS stream.
- **Video Live cannot take.** `video` is what works from OBS to a viewer, and today that is H.264 only:
  node-media-server passes HEVC and AV1 on as FLV codec 12 and 13, flv.js (the player, and the picture under the shared
  player's buttons) plays codec 7 only, so every viewer would see nothing (the recorder's ffmpeg reads HEVC from version
  8 on, not 6.1; `test/obs-refused.test.js` shows each with a real file). OpenRestream refuses any other video at the door and tells
  Live `POST /internal/openre/rtmp-door/refused { stream_ref, reason, video, words }` (the same token; `reason`
  `video_not_taken` or `no_picture`; `words` plain text of at most 400 characters, else 400; an unknown `stream_ref`
  404). Live's own RTMP server does the same without the door: the first video message of a publish decides, and HEVC,
  AV1, VP9 or any other is closed at once, with the words in OBS's log (an `onStatus` error). A key refused that way
  makes its next publish (OBS reconnects by itself) wait up to 3 s for its first video, so a reconnect with the same
  video is refused before a stream is made and no follower hears of it. The sentence, with the way to fix it, is kept
  for the slot (or the account key) for 10 minutes, in memory, and shown only to the streamer: Go live's line for the
  slot, the studio's connection card and the dashboard (`server/streaming/obs-refused.js`, `public/js/obs-refused.js`).
  It goes as soon as a stream of the slot runs. It is never in a public answer or an event.

- **Ending at the door.** Closing the push alone ends nothing: OpenRestream would push again 500 ms later. So End now,
  a force end by staff, a ban (the person, their alts, an address), a renewed key (a slot's or the account's), a
  deleted account and dead air each ask OpenRestream
  `POST http://127.0.0.1:4500/internal/rtmp-door/<stream_ref>/end` (`LIVE_RTMP_DOOR_OPENRE_URL`) with Live's service
  token (audience `openvibe.openre`, `openre.session.end`) to close OBS's side. Only for a stream a name was given
  for; once the change is committed; at most 2 s; never waited for, so the end itself is never slower. A renewed key,
  a ban and a deleted account also forget the names. Dead air keeps the stream marked ending until that answer (or
  the 2 s), then closes the push, so a push back is refused, never a new stream. OpenRestream away: the warning
  `[RTMP door] …: OpenRestream did not close live:…`, and OBS stays connected there until `hold_s` after Live stops
  taking the push (Live refuses the push of a banned person or a renewed key at once).

**The switch-over** (a person at the server, when nobody streams over RTMP):

1. Live: `LIVE_RTMP_DOOR=1` in `/etc/openvibe/live.env`, Live restarted. Check the journal line
   `[RTMP] Door open on 127.0.0.1:1937`. OBS still reaches Live's own server on 1935.
2. OpenRestream: `OPENRE_RTMP_DOOR=on`, a new worker generation (its README).
3. The ports: Live's server leaves the public port (`RTMP_PORT=1938` and `RTMP_PUBLIC_PORT=1935` in `live.env`, restarted; its
   HTTP-FLV moves to 9938 with it, which only Live itself reads; streamers are still told 1935), and OpenRestream takes 1935
   (`OPENRE_RTMP_EXTRA_PORTS=1935`, a new generation). OBS keeps `rtmp://<the same host>/live` and its key. Not 1936: that is
   OpenRestream's own public port. node-media-server listens on every interface, so 1938 stays closed to the outside (the
   firewall), as 9938 is.

**The way back:** OpenRestream lets 1935 go (`OPENRE_RTMP_EXTRA_PORTS=`, a new generation), Live takes it again
(`RTMP_PORT=1935`, `RTMP_PUBLIC_PORT=` empty, restarted), then `LIVE_RTMP_DOOR=` and `OPENRE_RTMP_DOOR=` off. Each OBS reconnects by itself, to
Live's own server, as after any restart today.

## What the server needs for each step

| Step | What the server needs | Turn it on | Turn it off |
|---|---|---|---|
| 1. WHIP and WHEP | The plane's unit and Live's drop-in, the env lines, the pinned release (below) | `LIVE_MEDIA_PLANE=1`, Live restarted when nobody is live | Remove the line, Live restarted when nobody is live |
| 2. The recorder | Nothing new: the plane binds no new port and only sends to 127.0.0.1:12000-12199, where Media listens. The pinned plane must be a release with step 2 (`can: plain` in its journal line `Live attached`), so the plane is moved to it when nobody streams (Upgrading the plane itself) | On with step 1, once the plane runs a step-2 release | As step 1. A plane left on a step-1 release keeps the recorder off |
| 3. Restreams (Twitch, YouTube, Kick, custom; WebRTC sources) | The plane now runs FFmpeg, so the plane's unit needs what Live's had for it: `ffmpeg` on its `PATH` (`/usr/bin`), read and execute on the OpenSSL FFmpeg (`RESTREAM_OPENSSL_FFMPEG`, else `<DATA_DIR>/bin/ffmpeg`; the unit reads the same env file), and outbound connections to the platforms' ingests (the unit has no address filter). The encoding CPU and memory move from Live's cgroup to the plane's. No new port, no new env line. The pinned plane must be a step-3 release (`can: plain, restream` in its journal line `Live attached`), moved to when nobody streams | On with step 1, once the plane runs a step-3 release | As step 1. A plane left on a step-2 release keeps restreams in Live, as before |
| 3b. (gone) | Nothing: the plane's relay of step 3b is removed, and a plane of any release works without it | | |
| 4. Site player and studio | Nothing new on the network. The pinned plane must be a step-4 release (`can: plain, restream, broadcast` in its journal line `Live attached`), moved to when nobody streams (Upgrading the plane itself). Optional: `LIVE_MEDIA_PLANE_CLAIM_MS` | On with step 1, once the plane runs a step-4 release | As step 1. A plane left on an older release tags nothing |
| 5. Thumbnails, AI frames, speech | The plane now runs the speech capture's ffmpeg, so its unit writes `<DATA_DIR>/asr` (`ReadWritePaths`, the directory made first) and has `ffmpeg` on its `PATH`. The held stills use 127.0.0.1:27100-27399 for ffmpeg's RTP (loopback, nothing on the network). The pinned plane must be a step-5 release (`can: … stills, capture` in its journal line `Live attached`), moved to when nobody streams | On with step 1, once the plane runs a step-5 release | As step 1. A plane left on an older release keeps the grabs and the capture in Live |

## Setting it up on the server

None of this is installed by the PR. These are the steps, in order, on the host (`ovhost` or by hand).

### 1. Env lines

In `/etc/openvibe/live.env`, which both units read:

```
LIVE_MEDIA_PLANE_SOCKET=/run/openvibe-live-media/plane.sock
LIVE_MEDIA_PLANE_SECRET=<openssl rand -hex 32>
# LIVE_MEDIA_PLANE=1 comes last, step 5
```

### 2. Pin the plane's release

`sudo ln -sfn /opt/openvibe.live/releases/<the current release> /opt/openvibe.live/media-plane`.
`ovhost` must not prune the release this link points at.

### 3. The plane's unit

The example is `deploy/systemd/media-plane/openvibe-live-media.service.example`. Copy it to
`/etc/systemd/system/openvibe-live-media.service`. What it sets:

- **User and code:** the service user (`ubuntu`), the pinned release `/opt/openvibe.live/media-plane`, the same env
  file as Live.
- **Restarts:** `Restart=always`, `RestartSec=1`, and no `PartOf=`, `BindsTo=` or `Requires=` on Live's unit, so a
  Live restart never reaches it.
- **Letting go at once:** `KillMode=control-group` and `TimeoutStopSec=5`. When the plane dies or stops, whatever is
  left in the unit gets SIGTERM and, 5 s later, SIGKILL (the default waited 90 s, and a restart waits for it too). The
  plane's FFmpeg do not need it: they end with the plane by themselves (When the plane is away). This is the net under that.
- **mediasoup's worker** is the plane's child; the RTP range, listen and announced IPs come from the env file.
- **Ports:** the RTP/ICE range only, and the unix socket in `RuntimeDirectory=openvibe-live-media` (0700, kept over a
  restart of the unit).
- **Memory:** `MemoryHigh=1536M`, `MemoryMax=2G` (idle it uses about 85 MB; restream encoders run here since step 3),
  `LimitNOFILE=65536`.
- **Sandbox:** `NoNewPrivileges`, `PrivateTmp`, `ProtectSystem=strict`, `ProtectHome=read-only`, and one writable path,
  the speech spool: make it first with `sudo install -d -o ubuntu -g ubuntu /opt/openvibe.live/shared/data/asr`.

### 4. Live's drop-in

The example is `deploy/systemd/media-plane/openvibe-live.service.d-media-plane.conf.example`. Copy it to
`/etc/systemd/system/openvibe-live.service.d/media-plane.conf`. It uses `Wants`, not `Requires` or `PartOf`, so
stopping either unit never stops the other, and lets Live reach the socket (`ReadWritePaths=/run/openvibe-live-media`).

Then `sudo systemctl daemon-reload && sudo systemctl enable --now openvibe-live-media`, and check the journal
says `ready on /run/openvibe-live-media/plane.sock`.

### 5. Turn the switch on when nobody is live

Add `LIVE_MEDIA_PLANE=1`, then `sudo ovhost deploy live --restart --wait-idle`.
This one restart still cuts, because the in-process worker goes. After it, `/api/ready` shows `media_plane` ok
(`attached: true`) and the journal says `media plane attached`.

## The health check

- **The plane:** `systemctl is-active openvibe-live-media`, and its journal: `ready on …` at its start, and at each
  Live start `Live attached (protocol 1, can: …); holding N object(s)`. It has no HTTP port.
- **Live:** `/api/ready` has a `media_plane` check. With the switch off it is `skipped` (`switch off`). With it on, its
  `detail` is `{ switch: 'on', attached, since, reason, streams: { plane, live } }`: attached since when, or the reason
  it is away (`not_running`, `refused`, `version`, `no_answer`, `no_secret`, `lost`), and how many streams are on the
  plane and on Live's own worker. Away is `degraded` (HTTP 200), never down: `sfu` stays ok, on Live's worker. Live's
  journal says `media plane attached (release …, worker PID …, N room(s) carried on…)` at each attach and
  `media plane away (…)` once when it goes, not at each try.
- **`restart_cuts`** in `/api/ready` and `/api/streams`: how many live streams a restart of Live now would cut, one
  number (`server/streaming/restart-cuts.js`). A stream is carried when its source sends into the attached plane on a
  transport the next Live takes back (a WHIP ingest, or a browser studio on a plane that says `broadcast`), and OBS
  through the RTMP door; every other
  live stream counts (RTMP, JSMPEG, Live's own worker, the switch off or `drain`). `null` when it cannot be read. A
  deploy can restart Live at once while it is 0.
- **A look at the plane** that does not take it over: `scripts/media-plane-look.js` (above, Upgrading the plane
  itself). It says the plane's release, protocol and `can`, whether a Live is attached, and what it holds in
  numbers; `--json` for a monitor. A plane with a different protocol from Live's still answers it, so the look tells
  "down" from "a release apart".
- Never check the plane by saying `hello` on its socket while Live runs: a newer hello takes over, and Live attaches
  again 500 ms later. The look is the way.

## When the plane is away

With the switch on and no plane attached (not started, crashed, a version that refuses, no secret), Live never fails a
stream for it:

- **New streams start on Live's own worker at once.** Live starts a mediasoup worker of its own, on the upper half of
  the RTP range. WHIP, WHEP, the studio, the player, the recorder, restreams, thumbnails and speech work there as with
  the switch off. Each room knows which worker holds it (`room.local`), and nothing the plane carries is asked of it
  for a room on Live's worker (`planeCan(what, roomId)`, `onLocal(roomId)`).
- **When the plane comes back** Live attaches and takes back what the plane holds, as at a restart. The streams on
  Live's worker stay where they are, with no gap, until they end; newer streams go to the plane. A room the plane
  lists for a stream that has a source on Live's worker is closed in the plane. For that time two workers run side by
  side; Live's own stops once its last stream ends (`Live's own mediasoup worker stopped` in the journal).
- **A plane that dies with streams on it.** Their rooms go at once, and they come back as after a restart of Live,
  onto Live's own worker, within the usual reconnect times: the WHIP and WHEP sessions are dropped without ending the
  stream (the stream row, its number and start time stay, and its heartbeat gives the publisher time), so the
  encoder's next offer lands on Live's worker; the player is told the source is gone; the studio is told its send
  transport is gone (`sfu-produce-request` with `gone`) and produces again at once (before, it answered "already
  producing" until its own connection timed out: 18 s without a picture in the test); the plane's FFmpeg and
  speech captures count as ended, so their restart rules run on Live's worker, and a speech capture starts again at
  the next tick with no pause (it did not fail by itself); the recorder moves to the new producer as at a reconnect.
  Nothing waits for the plane.
- The plane's own FFmpeg end with it, or the old FFmpeg keeps the destination's one publish slot and the
  restream Live starts again is refused. Each FFmpeg runs under `setpriv --pdeathsig KILL` (util-linux; it then execs
  ffmpeg in the same process, so the pid is ffmpeg's), so the kernel ends it the moment the plane ends, however it ends.
  Under systemd the unit's
  `KillMode=control-group` and `TimeoutStopSec=5` end anything left within 5 s. Before, an FFmpeg whose input stopped
  ignored systemd's SIGTERM until the SIGKILL 90 s later. A plane with no `setpriv` says so in its journal at its start.
- The held stills' port pairs (127.0.0.1:27100-27399) of the plane's rooms are given back when Live drops those rooms
  (the plane died, or an attach lists what it holds now). Before, each plane that died kept one pair held for the life
  of that Live.
- `/api/ready` says `degraded` with the reason (above), and the journal says it once.
- **Draining** (`LIVE_MEDIA_PLANE=drain`, The way back): if Live's own worker dies, the next new stream starts it again;
  new streams never go back to the plane.

So a stopped or failing plane unit costs the streams it held one reconnect, and nothing after that. The rehearsal's
third act measures each part (below).

`test/media-plane-away-chrome.test.js` checks the browser studio and the site's player in real Chrome: the studio runs
`broadcast.js`'s own produce code and the player is `stream-player.js` itself. Both play on the plane, the plane is
killed, the studio produces again on Live's own worker after 1.1 s, and the player plays it again after 1.6 to 2.7 s,
both on ports in Live's half. The stream keeps its row and start time, and the streamer sees no message. Without `gone`,
the same run took 18 s and 20 s.

## What still drops when Live restarts with the switch on

- RTMP streams: the encoder reconnects; a few seconds without picture, a new recording part, their restreams restart.
- JSMPEG streams: the publisher's request ends; the stream is back only if its script starts FFmpeg again.
- The picture-in-picture, agent and camera-overlay players (`stream-pip.js`, `agent-player.js`,
  `broadcast-cam-pip.js`): they build their transports again, as before the plane.
- An AI viewer's one-shot sound grab, and a thumbnail or AI frame grab in progress at the restart (the next grab works
  as soon as Live is back).
- Every `/ws/broadcast` socket, the chat-side effects that ride on it, and live events (SSE): they reconnect, as today.
- New WebRTC streams while Live is down (a second or two): a WHIP POST waits in nginx's queue on the systemd socket.

## The way back

- **While streams run:** set `LIVE_MEDIA_PLANE=drain` and restart Live (`ovhost deploy live --restart`). Live attaches
  and takes back every stream the plane holds, so this restart cuts nothing. From then on new streams start on Live's
  own worker even with the plane attached; the plane's streams stay on it until they end. `/api/ready` says
  `media_plane.detail.switch: 'drain'`. Before the plane is stopped, the operator checks that
  `media_plane.detail.streams.plane` is 0 (and, once the look is there, the plane's own idle check); a plane stopped
  earlier costs those streams one reconnect, onto Live's worker (above). Then
  `sudo systemctl disable --now openvibe-live-media`, and remove the line at the next Live deploy. That deploy, and
  every one while the line says `drain`, cuts the streams on Live's own worker, as with the switch off.
  `test/media-plane-away-drain.test.js` runs this with processes: a WHIP stream on the plane, Live restarted with `drain`
  (the stream goes on, longest gap 92 to 100 ms), a new stream on Live's own worker, the first stream ends
  (`streams.plane` is 0), the plane is stopped, and the new stream goes on (longest gap 81 to 83 ms).
- **Quick:** remove `LIVE_MEDIA_PLANE=1` (or set it empty) and restart Live when nobody is live
  (`ovhost deploy live --restart --wait-idle`). Live starts its own worker again: exactly today's path. Then
  `sudo systemctl disable --now openvibe-live-media`. Leaving the plane running does no harm, but it holds no streams.
- **Code:** reverting this PR removes the switch. With the switch off the plane is never contacted, so the revert
  can land at any time.
- No migration and no data: the plane keeps nothing on disk, and the database is untouched.

## The rehearsal

`scripts/media-plane-rehearsal.js` runs a restart with every step on, beside production, before the switch is turned
on there. From a release directory, as the service user:

```
cd /opt/openvibe.live/current && node scripts/media-plane-rehearsal.js [--restarts 2] [--keep-logs DIR] [--ports MIN-MAX]
```

It needs Chrome, ffmpeg, mediasoup's worker and PGlite (a dev dependency) in the release. It installs nothing and
changes nothing on the server.

**What it starts.** All of it is its own, under one fresh directory in `TMPDIR`:

- a media plane with its own socket and a secret it makes;
- a second Live (`test/helpers/media-plane-live.js`: Live's own SFU, WHIP, WHEP, `/ws/broadcast`, recorder, restream,
  thumbnail and speech code) on a free port on 127.0.0.1, with its own `DATA_DIR` and an embedded
  PGlite database it makes;
- a fake Media and a fake restream destination (an RTMP ingest), both on 127.0.0.1;
- headless Chrome. One page publishes a picture and a tone over WHIP and watches it over WHEP. A studio page and a
  player page do the same over `/ws/broadcast`. The stream is recorded, restreamed to the fake destination, its speech is
  captured, and a thumbnail and an AI frame are taken.

Then it stops its Live with SIGTERM, then SIGKILL (in turn, `--restarts` times), and starts it again each time.
Then, as its third act, it kills the plane (SIGKILL) with everything running. It ends none of the plane's FFmpeg
itself: they must end with the plane by themselves (When the plane is away), and one still running after 2 s is
ended and marks the restream row not OK. Its publisher sends a new offer once its connection leaves `connected` (as an
encoder does), and the studio page and player page do what Live asks of them.

**What it prints.** First the settings it uses: the release, the port, `DATA_DIR`, the socket, the RTP ports, the
fakes and the limits. No secret is printed: the plane's secret is made for the run and never shown. Then one line per
restart, then the table:

| Part | Before and after | Longest gap |
|---|---|---|
| publisher | WHIP session | 0 unless its connection left `connected` |
| viewer | WHEP session | between two decoded frames |
| player page | its consumer | between two decoded frames |
| studio | its producer | between two sent frames |
| recording | the VOD | between RTP packets at Media |
| ffmpeg restream | FFmpeg's pid | between chunks at the destination |
| speech | the capture's FFmpeg pid | how late a 5 s segment came |
| thumbnail | the still the plane holds | from Live's start until a grab that works began |

A part is OK when it is the same before and after and its gap is at most 500 ms. The WHIP and WHEP sessions count as the
same only if Live still holds them after the restarts (a DELETE would reach them); the new ones of the third act get
their DELETE at the end. A thumbnail grab itself takes 5 to 7 s (ffmpeg's 4 s probe), before a restart as after, so the
rehearsal does not count that time as a gap.

Exit codes:

- 0: every part is OK.
- 1: a part is not OK, or the run failed.
- 2: it refused, or cannot run here (no Chrome, ffmpeg, mediasoup worker or PGlite). Then nothing was rehearsed.

On this PC, with two restarts, it took 45 s, and every gap was 0 to 122 ms.

Then a second table, for the plane killed: for each part, how long it was away (from the kill until it worked again),
how long after its source came back (for the parts fed by the WHIP stream: from the publisher's new offer) and where it
is now. A part is OK when it came back within 30 s on Live's own worker (a WebRTC connection whose media port is in
Live's half, an FFmpeg that Live started, and the rest because `/api/ready` counts every stream on Live's worker), and
within 6 s of its source. The publisher's own time is the encoder's: Chrome seeing a dead connection. Thumbnails are
grabbed from the moment the source is back. On this PC, over three runs (12-29): the studio 0.1 s, the player page
1.6 s, the publisher 7.2 to 7.3 s; after their source the viewer 0.05 to 2.1 s, the recording 0.3 to 0.5 s,
the restream 3.1 s (0.8 s to see which producer sends, then FFmpeg's probe and the
destination's RTMP) and speech 3.0 to 3.2 s (the next tick, then its first segment); the first thumbnail grab after the
source worked. The plane's FFmpeg processes ended within 52 ms of it. The thumbnail was grabbed only after every other part, so it showed the same time. The two tables take about
75 s together.

**What it refuses**, before it makes anything:

- `DATABASE_URL` or `DATABASE_DIRECT_URL` set at all. It names only the database, never the URL: either
  production's `ov_live` or a database the rehearsal did not make.
- `--ports` that overlap production's RTP range (10000-10100, as in `.env.example`), Media's 12000-12199, the stills'
  27100-27399, port 3000, or `MEDIASOUP_MIN_PORT`-`MAX_PORT` of the shell it runs in. Also any port in the range that
  is in use (`/proc/net`). Without `--ports` it takes the first free 200 between 20000 and 32000 and uses the lower
  half: one part for the plane, the other for Live's own worker.
- a `TMPDIR` that is not an absolute path, that lies in the release or in `/opt/openvibe.live` (a link into either
  counts), or that is too long for the unix sockets under it; and `--keep-logs` inside `/opt/openvibe.live`.
- anything LIVE_DRILL refuses for its Live (`server/drill.js` `problems()`): a `DATA_DIR` inside the checkout or
  `/opt/openvibe.live`, port 3000, a HOST that is not loopback, a socket from systemd.

**What it never touches.** It reads no env file:

- it hands its processes a fresh env, not its own;
- it runs them from its own directory, so no `.env` in the release is read.

It binds nothing of production's: no socket, port range or directory of the running Live. It loads a guard into its
Live and its plane, as LIVE_DRILL does: a connection or a UDP packet reaches only the run's own
ports on 127.0.0.1 (its RTP range, its Live and its fakes, `OV_REHEARSAL_PORTS`) or a socket in the run's directory,
in every form of `net.connect`, dgram `send()` and dgram `connect()`. So a service whose default address is a port on
127.0.0.1 (OpenVibe.AI's 4700, Chat's 4400) looks down to its Live, as every other service does. Each one refused is
a `[rehearsal] refused …` line in the logs and is counted at the end; a call of Live's to the Network (pointed at the
dead 127.0.0.1:9) counts too.

**Its limits.** The rehearsal runs at nice 10. A watchdog process in a session of its own checks every 500 ms:

- whether the rehearsal is still there;
- whether it has run under 5 minutes;
- whether its processes use under 1.5 GB of proportional memory between them.

Past a limit, the watchdog asks the rehearsal to stop. When the rehearsal ends in any way (normally, after Ctrl-C, a
crash, SIGKILL or a lost terminal), the watchdog ends everything it left and removes its directory. It first copies
the logs to `--keep-logs DIR` if that was given. Every process the rehearsal starts carries a random mark of the run
in its environment, from its first instruction. The rehearsal and the watchdog signal only processes with that mark,
so never anything they did not start.

The test is `test/media-plane-rehearsal.test.js`:

- the refusals (production's database, another database, production's ports, a port in use, a relative `TMPDIR`
  and one in the release or in production, each before it makes anything);
- the guard: TCP and UDP to a port on 127.0.0.1 that is not the run's, or past 127.0.0.1, are refused;
- a full run with two restarts, whose table is all OK, then the plane killed, whose FFmpeg end by
  themselves and whose second table has every part back on Live's own worker, within 6 s of its source; it leaves no
  process and no directory, and `--keep-logs` keeps its logs;
- a run killed with SIGKILL while its 14 processes ran, which leaves nothing either.

## Steps

1. **Done:** the separate process, WHIP ingest and WHEP viewing of a stream carried through a Live restart or
   crash, and Live re-attaching. Behind `LIVE_MEDIA_PLANE`, off by default.
2. **Done: the recorder in the plane**, so the VOD has no seam and there is no second VOD (above).
3. **Done: restreams in the plane**, so Twitch, YouTube, Kick and custom destinations stay up (above).
   Step 3b, a relay in the plane, was built and is removed again.
4. **Done: the site's own player and the browser studio** (above). Next for it: the studio's restart notice can say
   "reconnect quietly" when its transport was taken back, and the picture-in-picture, agent and camera-overlay
   players (`stream-pip.js`, `agent-player.js`, `broadcast-cam-pip.js`) can ask theirs back the same way.
5. **Done: live thumbnails, AI frames and speech capture** on plane consumers (above). Also the unit file and drop-in
   as examples (`deploy/systemd/media-plane/`), and the take-back's two repairs (a transport with no consumer is
   refused; a take-back that cannot be sent builds again at once).
   **Done since:** a look at the plane that does not take it over from Live (`scripts/media-plane-look.js`, for the
   health check and the plane's update), the plane's update sequence (above), `program` and `bin` across neighbouring
   releases, and the review fixes of step 3; the rehearsal (above), the script an operator runs against a second Live
   on another port of the same server; with the switch on and no plane, Live falls back to its own worker for new
   streams and says so in `/api/ready` (When the plane is away), and `LIVE_MEDIA_PLANE=drain` turns it off while
   streams run (The way back); the studio produces again at once when the plane dies, checked in real Chrome with the
   studio's and the player's own code; `drain` with processes; and the rehearsal's third act, the plane killed. Then a
   plane that dies lets go at once: its FFmpeg end with it, its unit ends what is left in 5 s, the held stills' ports
   are given back.
6. **`ovhost`**: installs the plane unit and drop-in, keeps the pinned release from pruning, and
   `ovhost restart live-media --wait-idle`. Then the 45-minute stopgap can go for streams the plane carries.

Known today, outside the plane: a WHEP answer carries the router's payload types, because mediasoup consumers send
on them. A viewer whose offer numbers VP8 differently (a Chrome offer gives VP8 96, the router 101) gets packets and
decodes none. The test's viewer numbers its offer the router's way. WHEP for any offer needs a mapping per viewer, for
example a router of its own with the offer's payload types, piped from the stream's router.
