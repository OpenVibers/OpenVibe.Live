# Broadcasting Guide

OpenVibe.Live supports four live broadcast methods, each suited to different use cases.

For a chat-free channel player that can float across OpenVibe sites, see [Channel embeds](embed.md) or visit `/docs/embed`.

## Broadcast Methods

### WebRTC (Browser)
- **Best for**: Quick streams directly from your browser
- **Latency**: Sub-second
- **Setup**: Click "Go Live", grant camera/mic permissions
- **Features**: Screen share, camera PiP overlay, live stats, camera switching

### RTMP (OBS/Streamlabs)
- **Best for**: Professional streaming with OBS, multi-scene setups
- **Latency**: 2-5 seconds
- **Setup**: Copy Server URL and Stream Key into OBS
- **Features**: Full OBS feature set, live thumbnail preview on broadcast page
- **If viewers hear an echo:** look at OBS's audio monitoring (Edit → Advanced Audio Properties, *Audio Monitoring*).
  A microphone set to *Monitor and Output* plays itself back out of the speakers, the microphone picks that up again,
  and the stream gets a loud echo (Maticus's "920 mic", 2026-10-26). Set microphones to *Monitor Off*, or monitor
  on headphones only. A browser source that plays chat voice or channel sounds can stay on *Monitor and Output* if you
  want to hear it, but only when no microphone can hear your speakers.

### WHIP (OBS, FFmpeg, GStreamer — or any web page)
- **Best for**: WebRTC-native encoders and custom publishers, including browser-only sites
- **Latency**: Sub-second
- **Setup**: Choose *Streaming method: WHIP*, copy the WHIP URL into OBS (Service: WHIP) or `ffmpeg -f whip`
- **Features**: VP8/H.264 + Opus, auto-creates the live session on first POST, open CORS so a static page can publish with `RTCPeerConnection` + `fetch()` — see the [WHIP Ingest API](whip.md) / [Publishing from a browser](whip.md#publishing-from-a-browser) and the hosted [browser publisher](https://openvibe.live/whip-publisher.html)

### OpenRe.Stream (OBS, restreaming everywhere)
- **Best for**: Streaming to Twitch, YouTube, Kick and other servers at the same time as your OpenVibe Live channel
- **Setup**: Create a stream on [openre.stream](https://openre.stream), copy its RTMP server and key into OBS, and add
  your other destinations there
- **On Live by default**: each stream made on OpenRe.Stream gets its own slot on your channel, marked *managed on
  OpenRe.Stream*. Its sessions go live on `openvibe.live/@you` with chat, clips and VODs, through the OpenRe.Stream mirror
  (`server/openre/mirror.js`). Switch "Show it on my OpenVibe Live channel" off on OpenRe.Stream and Live ignores that
  stream; your other destinations keep going.
- **How**: OpenRe.Stream calls `POST /internal/openre/slots` (capability `live.openre.slot.bind`,
  [server/openre/bind.js](../server/openre/bind.js)) with a Network service token. Live creates a new slot with
  `ingest_authority = 'openre'`, or returns the one already bound to that stream. It never changes an existing slot.
  A person needs a Live account first, which they get by signing in to openvibe.live once.

### JSMPEG (FFmpeg)
- **Best for**: Headless/embedded streaming (Raspberry Pi, IP cameras, 3D printers)
- **Latency**: ~1 second
- **Setup**: Run FFmpeg command with the provided endpoint
- **Features**: Flexible input sources, low resource usage
- **Recorded** like every other stream: from the first picture or sound the relay gets, OpenVibe.Media encodes it to
  H.264/AAC, so it has a replay, clips and a transcript ([VODs and clips](vods-and-clips.md)). Sound sent alone to the
  audio port is recorded with the picture when both are live.
- **Plays anywhere**: the viewer's browser decodes the stream in JavaScript (MPEG-1 video, MP2 audio) and draws it on a
  canvas, so it needs no H.264 decoder, no Media Source Extensions and no WebRTC. That is why it plays in in-game and
  embedded browsers built on the Chromium Embedded Framework (CEF), whose default builds leave out the H.264 and AAC
  codecs, and in older or unusual browsers where the other players cannot start.

### Captions from OBS or an encoder

A stream from the browser studio has its own Captions button. A stream from OBS, WHIP, FFmpeg or another encoder has
one switch instead, in its card on the Go live page (there while the slot waits for the encoder and while it is live):
**Captions**, off to begin with, kept for that slot. It reads: "Your words are transcribed on OpenVibe servers and shown
to viewers 5 to 15 seconds later." It works on a running stream: no restart, and off stops the next line.

- **How**: Live already writes a live transcript of every listed stream (`server/ai/timeline-job.js`: one ffmpeg per
  stream cuts its sound into pieces, each decoded once on the live lane). With Captions on, each final line of that
  transcript goes the way a studio's caption goes (`server/ai/encoder-captions.js`, `_relayCaption`): to the viewers'
  players, drawn on the picture, and on to the restreams through OpenRestream (`server/openre/captions-out.js`), with
  the channel's speech language and the time the line was said. Nothing is decoded twice.
- **Every player**: a viewer watching over WebRTC gets the lines on the socket it watches with. A viewer of an RTMP or
  JSMPEG stream watches through HLS, FLV or the canvas player, which have no such socket: while the stream's answer says
  `captions: true` (the channel page reads it when the player starts and at each status poll, every 15 s), the player
  opens one light socket, `/ws/broadcast?role=captions&streamId=N`, that only hears `caption-cue` lines and answers
  `ping`. It uses the path the viewer socket already uses (`server/net/ws-paths.js` serves `/ws/broadcast`, and nginx's
  `location /` passes its upgrade), so no new path. It is never counted as a viewer, joins no room and gets no media or
  ICE servers; at most 16 per address. It is refused with 4006 while captions are off, closed with 4006 the moment the
  switch goes off and with 4020 when the stream ends; the player closes it with itself, waits for the stream's answer
  before asking again after a refusal, and backs off (3 s, doubling to 5 min) when it drops.
- **Shorter pieces**: a stream with Captions on and no studio gets 4 s pieces instead of the usual 10 s
  (`AI_HEAR_CAPTION_SEGMENT_SEC`, `stream-audio.js CAPTION_SEGMENT_SEC`): the timeline starts its capture again with
  that length, numbering on, and each run keeps its own length for the pieces' times (`pendingSegments` says
  `segmentSec`). It goes back to 10 s when Captions goes off, and for 10 minutes when the live lane does not carry the
  short pieces: a 4 s piece that took more than 2 s to decode, or decodes waiting on the lane. A length changes at most
  once in 30 s, so a switch flipped back and forth does not restart ffmpeg each time. The restart itself costs the
  captions of the piece being cut at that moment.
- **How late**: a line shows once its piece has ended (up to one piece of waiting), the transcript has taken it (up to
  2 s) and it is decoded. Measured with a fake runner that decodes at a quarter of real time (a 10 s piece in 2.5 s, as
  `transcribe.js` records for the live lane), from the moment a line starts to be said to its arrival on a viewer's
  socket (`test/encoder-captions-delay.test.js`): **4 s pieces: 5.0 s median, 6.5 s at most; 10 s pieces: 9.5 s median,
  14 s at most.** Hence "5 to 15 seconds" on the switch. A line older than three pieces (12 s with 4 s pieces, 30 s with
  10 s pieces) when its decode ends is dropped, not shown late. The log line
  `[AI-Timeline] stream N +Xs (Ys behind live …): … captions A sent B too late` gives it for each piece on a real stream.
- **Nothing is sent** while the stream is silent or muted, after it ends, for an unlisted stream (no transcript is made
  of it), or when a studio is connected to the stream (the studio sends its own). The words are never written to logs.
- **Needs** `LIVE_CAPTIONS=1` on the server and the live transcript on (`ai_timeline_enabled`, transcription on);
  without them the switch is not shown and no answer says `captions`. Only the slot's owner sees the switch's state or
  changes it (`PUT /api/streams/managed/:id { "encoder_captions": true }`); viewers only see `captions: true` on the
  live stream while its lines show.

## Broadcast Page Features

### Live Controls
When streaming via WebRTC browser, you have access to:
- **Stop Stream** — End the broadcast
- **Mute** / **Camera off** — Silence the microphone or black out the camera without ending the stream (the track is
  disabled; the choice holds when the camera is switched or a track recovers)
- **Flip camera** — Front ↔ back in one tap (shown when the device has more than one camera)
- **Choose camera** — Pick any camera from a list
- **Share screen** — Share screen/window/tab
- **Camera in corner** — Picture-in-picture camera over a shared screen
- **Mic** — Add or remove the microphone while sharing a screen
- **Stream health** — Show bitrate, FPS, resolution, codec overlay
- **Test chat voice** / **Skip spoken message** — Hear how chat is read aloud; stop the current message and clear the queue
- **Hide preview** — Hide your own preview (you stay live; saves CPU and battery)
- **Watch as viewer** — Open your channel the way viewers see it (real mediasoup consumer path)
- **Clip** — Create a clip from the live stream
- **Media requests** — Media request PiP player

### The live studio on a phone
On a phone (narrower than 760 px, or a phone turned sideways), a browser stream opens the live studio
(`public/js/broadcast-studio.js`): the camera fills the screen, the stream chat sits over the bottom of the picture,
and the controls sit on top. The top bar has LIVE, time live, people watching, restream status and connection, with
**End** (it asks first). The right-hand rail has Flip, Mute, Camera, Light (the torch, when the camera has one), Chat,
Clip (the last 30 seconds) and More, a sheet with share, watch as viewer, choose camera, screen, media requests, a
one-minute clip, chat read aloud, the restream controls, stream health, all settings and **Full page** (the classic
page, with a button back). The studio drives the same functions as the page and reads its counters.

### Picture-in-picture
A slot can show up to three other streams over its own:
- your webcam on a slot of its own while the main slot is a screen share;
- a second angle;
- anyone's stream on OpenVibe.Live.

Each stays a stream in its own right, with its own VOD, clips, transcript and restreams. A PIP shows while its stream is
live, and appears within 30 seconds when that stream goes live after the page opened.

**Setting it up:** open the slot's **Settings → Picture-in-picture**.
- Add one of your slots, or type another streamer's @name and pick one of theirs.
- For each PIP, choose where it starts (a corner and a size) and whether it starts with sound.
- Changes save at once.

**What viewers can do:** move, resize, mute or hide each PIP for themselves, and the page remembers it per stream.
- A PIP that can't play shows "… is offline" and can still be hidden.
- A PIP's name opens that streamer's channel.

**Limits:** an 18+ stream shows only over another 18+ stream, and a banned streamer's slot shows nowhere.

**Your camera during a screen share** goes out as a stream of its own by default (screen share settings, **How the
camera goes out**):
- It goes live on one of your slots: the first of your idle slots already listed as a PIP here, else a new
  "<title> camera" slot, added at the corner and size you chose.
- It gets its own VOD.
- Viewers can move it or tuck it aside (below).
- It plays over the screen share's VOD where it was.
- It ends with the screen share, or when you turn the camera off.

**What viewers can do with a PIP** (phone and desktop alike):
- Drag it anywhere: dropped over the player it sits in the player, anywhere else it floats over the page and stays on
  screen while they scroll. A flick carries it on; near an edge it snaps to it.
- Throw it past a side (or press its »): it tucks into that side, a tab with its picture still going; a tap brings it back.
- Size it from its corner, with two fingers, or with a double tap (small and large); mute it; put it back where you put
  it (↺).
- Listen to it instead of the stream (the headphones: the stream is muted until they press it again), or pop it out of
  the browser into the system's own picture-in-picture window, on top of everything (where the browser can).
- While it connects, or when its picture stops, it shows the OpenVibe mark at work over its last frame and tries again
  by itself.
- Where they put it is kept per slot in their browser and, signed in, in their account, so it is there next time.

Restreams to Twitch, YouTube and the like get the screen only. Choose **Drawn into the screen share** to paint the
camera into the picture as before, so restreams show it too.

API: `GET`/`PUT /api/streams/managed/:id/pips` (`{ pips: [{ source_msid, x, y, w, muted }] }`, fractions of the
player), `GET /api/streams/pip-sources?username=` (a streamer's slots; another streamer's unlisted slots are not
among them, cannot be picked by number, and one picked before it was unlisted no longer shows), and
`GET /api/streams/:id/pips` (a live stream's PIPs now; for a named unlisted slot's stream, like `/:id/health`,
`/:id/history`, `GET /api/streams/:id` and `/channel/:username/resolve/:ref`, only by `?slot=<its name>`, or for its
streamer and staff). The stream objects carry `pip_overlays`. A streamer's own unlisted slot shows as a PIP over their
listed stream only to them and staff (its name is the only key to it); over a slot that is unlisted too, it shows to
whoever has that slot's link.

### Viewer counts across platforms
A live stream's viewers are counted wherever it goes out (`server/streaming/viewer-places.js`): OpenVibe itself (the
larger of Chat's count and the player sockets') and each restream destination of the stream's slot
(Twitch through Helix, Kick through its API, YouTube with a `youtube_api_key` site setting; a platform that gives no
number is listed as live without one). `GET /api/streams/channel/:username` gives each live stream these
`viewer_places`. The channel player's count and the broadcaster's (the go-live page, the OBS/JSMPEG/WHIP panels and the
phone studio) are their sum, and a tap on the player's count or the studio's lists them (`public/js/viewer-places.js`).
The broadcaster's page reads the same answer every 20 seconds, so both sides see one number.

### Stream Chat
The broadcast page includes an embedded chat sidebar with:
- Full chat functionality (emotes, GIFs, TTS)
- **Pop Out Chat** button — opens chat in a separate window (lightweight WebSocket popup)
- User list and chat settings
- Mobile: floating action button to toggle chat overlay

### Disconnect Handling
- Visual disconnect alert banner when the connection drops (a browser broadcast's connection, or the
  encoder's RTMP feed stopping after it was received)
- **Audible alert** — opt-in audio beep on disconnect (enable in Audio settings → "Disconnect Sound Alert",
  or Alerts → "Disconnect Audio" in the encoder settings; one preference, kept in this browser)
- **Low-bitrate alert** — opt-in (Audio settings → "Low Bitrate Alert"): when a browser broadcast's upload
  stays under 30% of its target bitrate for about 18 seconds, a warning and a lower beep, once until it recovers
- Automatic reconnection with exponential backoff (3s → 30s max)
- Connection status indicator (protocol name when connected, status when not)

**One page holds a stream.** A stream open in two studio pages (you left the browser and came back in another tab, or
opened the studio on a second device) is sent by one of them: the newest thing you did decides which. Go live, Resume
and Continue here take the stream over, and the other page stops: it lets go of its camera and microphone (on an
iPhone only one page can hold them), says "Your stream goes on in another window" and offers Continue here, which takes
it back with a fresh camera. The stream itself goes on and its viewers see no cut. A page that only reconnects by
itself (after the background, a lost network) never takes the stream from a page that is still there: the server
refuses it with close code 4011 (4010 tells a page that another page pressed in), and it stops the same way; if the
other page is gone (closed, or silent past the 30 s ping), it takes the stream back as before. The same page connecting
again (a network change) replaces itself. Should two pages still take the stream from each other more than 4 times in
30 s, the server keeps the page last pressed in and logs one line. On a media plane (docs/media-plane.md) the send
transport's key stays with the page it was given to.

### RTMP Preview
When using RTMP, the page shows your stream's live thumbnail (`/api/thumbnails/stream-<id>-live.jpg`),
checked every 10 seconds. Live thumbnails, the ones the live cards show too, are refreshed about every
2 minutes: the server grabs a frame from RTMP, JSMPEG and WebRTC/WHIP streams, and a browser broadcaster
with a visible tab posts its own.

## What viewers get, whatever the method

The viewer's player is the same for every way of going live; only the engine underneath differs: WebRTC through the
SFU, HLS through hls.js (the browser's own HLS player only on an iPhone, which has no MediaSource), HTTP-FLV through
flv.js as HLS's backup feed, and JSMPEG on a canvas with Web Audio. One module, `public/js/ov-playback-life.js`, follows
the page's life for all of them (hidden and shown, frozen and resumed, back from the back/forward cache, the network
back, through `public/js/ov-wake.js`, which the embed and the popout load alone), and each method plugs in an adapter.

- **Behind another app or tab** a stream with sound keeps playing, so it can be listened to with the screen off.
  A muted one may rest (JSMPEG stops decoding; a phone's browser pauses muted video behind other apps) and is playing
  again the moment the page is back, at the live edge rather than behind it.
- **The phone's media controls** (lock screen, notification) show the stream's title, the channel and its picture,
  with play and pause; a pause there is the viewer's own and is kept. Desktop Chrome can float the video on its own
  when the tab is left (picture-in-picture), where the browser offers it.
- **Coming back** never asks for a reload: a signaling or relay connection that died while the page was away is
  opened again at once, a receive transport that failed is rebuilt, and HLS/FLV jump back to the live edge.
  Nothing is retried while the page is hidden (a hidden page's timers are throttled); the return does it.
- **A network that drops** is retried with growing waits up to 30 s, for as long as the viewer is there: hls.js
  reloads, recovers media errors and falls back to HTTP-FLV; HTTP-FLV opens a new connection; the iPhone's player loads
  the playlist again; WebRTC watches again on a fresh transport. A socket stuck connecting is closed after 10 s and
  retried.
- **A frozen picture** is caught: WebRTC's watchdog (`ov-viewer-health.js`) asks for a keyframe, then restarts the
  transport, then rebuilds the session; a picture stuck on the screen while frames still decode is attached again;
  a video the browser paused is played again. HLS and FLV start the feed again after 5 s without progress (2 s just
  after a return).
- **A picture that stands still because of the source** is waited for, not recovered from (12-16): the streamer's
  camera is paused or shows only black, the producer under the viewer is gone, or the source sends nothing. Nothing
  the viewer does brings that picture back, so the watchdog stops climbing its ladder and says so in its telemetry
  (`hold=source-paused|source-black|source-gone|source-silent`). The server tells it at once when a producer goes
  under a viewer — watch the current one, or the source is unavailable — instead of leaving it to find out from a
  keyframe ask that has nothing to ask. A session that keeps needing a fresh transport gets more time before the
  next one, and a viewer far behind the live edge (frames waiting over 1.5 s in the jitter buffer, three samples running)
  gets one — measured on the frames since the previous sample, and never more often than every two minutes for as
  long as the viewer stays on the stream.

Every case above is exercised on a playback rig (a real channel page in Chrome, its stream pointed at a local live
source): switching away for 25 s with and without sound, a 20 s network drop while away, and the page frozen and
resumed, each method with the old and the new player.

## Multi-Stream
You can run multiple simultaneous streams (e.g., different cameras). Each gets its own tab in the broadcast page with independent controls and viewer counts.

## Stream Settings
Configurable per-stream settings include:
- Video resolution and frame rate
- Target bitrate
- Audio device selection
- TTS mode and voice settings
- Auto-reconnect behavior
- Stream title and category

### What the browser encoder is asked for
A browser broadcast reaches the SFU through mediasoup-client (`public/js/broadcast.js`, `_handleSfuProduceRequest`;
the options come from `sfuVideoProduceOptions` in `broadcast-state.js`):
- **Codec:** the settings' Codec Preference (VP8 or H.264). Under Auto, a phone or tablet sends **H.264**, which its
  hardware encodes, and a computer sends the router's first codec (VP8). Screen shares stay on the router's first codec.
  The recorder, restreams, live thumbnails and AI vision build their pipelines from the producer's codec, as they do
  for H.264 from OBS over WHIP.
- **Limits:** Max Bitrate and FPS are the encoding's `maxBitrate` and `maxFramerate`, and the start bitrate is
  `min(2500, target)` kbps. A camera keeps its frame rate under pressure (`degradationPreference: maintain-framerate`:
  resolution drops first); a screen share keeps its detail.
- **Changed while live:** resolution, frame rate and bitrate apply without a restart (`applyBroadcastQuality`: the
  camera's `applyConstraints` and the producer's encoding parameters), from the settings or the phone studio's Video
  quality.
- **Battery saver** (`openvibe_battery_saver` in localStorage, this device only): 480p, 30 fps, at most 1 Mbps.
- The browser's own VOD recorder is only a fallback: it starts when `GET /api/vods/stream/:id/recording` says the
  server is not recording the stream after about 24 seconds, never when the channel records nothing, and it stops when
  the server refuses a slice (403).
- On a phone, the frame watchdog reads the camera track's frame count (MediaStreamTrack stats) instead of copying a
  frame every second (a computer still copies one each second: that keeps PipeWire capture awake).
