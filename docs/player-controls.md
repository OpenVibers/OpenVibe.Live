# The live player's controls

Everything a viewer can do with the channel's player today, at 390 and 1280 px. This is the list the move to the one
shared player (openvibe-shared `ov-player-core.js`, plan-one-player §4–5 step 4) must keep: nothing on it may go away.
`test/player-controls-walk-chrome.test.js` reads the table below. For every row with a selector it walks the control
on the real channel page in Chrome, live, rewound, under a robot's stage with a game, on a vertical stage and full
screen, at 390 px (also with the chat open), on a phone held sideways (878x321, 740x300) and at 1280 px, with Live's
own row and with the shared one (the last column): the control is there, it is on the video (not below it), it has a
name a screen reader says, it is at least 44 px tall on a touch screen, a press reaches it (nothing covers it), no two
controls in the row lie over each other, and Tab from the player reaches every one that is on. Nothing below the
player moves when the controls show. A row with
no selector is proved by the tests it names, and the walk checks that those test files exist.

"Shared part" is the part of the shared player that has the same control: `player` (player.js), `prefs`
(player-prefs.js), `captions` (ov-captions.js), `timeline` (ov-timeline.js with ov-seek-preview.js), `float`
(ov-float.js). "Live's own" means Shared has nothing for it yet.

| Control | On the page | Shared part | Proved by | With LIVE_SHARED_PLAYER |
| --- | --- | --- | --- | --- |
| Play and pause | `#btn-play-pause` | player | `player-bar-before-sound-chrome.test.js` | `.ov-player-play` |
| Mute | `#btn-volume` | player | `player-bar-before-sound-chrome.test.js` | `.ov-player-mute` |
| Volume | `#volume-slider` | player | `phone-volume.test.js` | `.ov-player-volume-slider` |
| Volume and mute kept, also across sites | — | prefs | `player-prefs-live.test.js` | — |
| "Tap for sound", volume keys turn the sound on | — | player | `player-bar-before-sound-chrome.test.js` | — |
| Rewind bar | `#dvr-progress-bar` | timeline | `dvr-seek-chrome.test.js`, `player-shared-bar-chrome.test.js` | `.ovtl-track` |
| Clock under the pointer | `#dvr-preview` | timeline | `player-dvr-preview-chrome.test.js` | `.ovtl-preview` |
| Hover pictures | — | timeline | `live-dvr-frames-chrome.test.js`, `player-bar-before-sound-chrome.test.js`, `player-shared-bar-chrome.test.js` | — |
| Previous and next highlight | — | timeline | `player-dvr-highlights-chrome.test.js`, `player-shared-bar-chrome.test.js` | — |
| Copy link to this moment | `#dvr-share-btn` | timeline | `dvr-moment-chrome.test.js`, `player-shared-bar-chrome.test.js` | `.ovtl-share` |
| Time behind live | `#dvr-time-display` | timeline | `player-live-clock.test.js` | the same |
| "LIVE": back to live | `#dvr-live-btn` | timeline | `dvr-seek-chrome.test.js`, `player-shared-bar-chrome.test.js` | `.is-golive` |
| Keys: ← rewinds 10 s, then 5 s; → goes 5 s on | — | Live's own | `player-controls-walk-chrome.test.js`, `player-dvr-parts.test.js` | — |
| Watching now | `#viewer-count-badge` | Live's own | `player-controls-fit.test.js` | the same |
| Time live (not on a phone) | `#uptime-badge` | Live's own | `player-controls-fit.test.js` | the same |
| Stream stats (not on a phone) | `#btn-stats` | Live's own | `player-controls-fit.test.js` | the same |
| Clip | `#btn-clip` | Live's own | `player-controls-fit.test.js` | the same |
| Full screen, with chat beside it | `#btn-fullscreen` | player | `fullscreen-fallback.test.js` | `.ov-player-full` |
| Robot controls (a channel with a robot) | — | Live's own | `player-bar-before-sound-chrome.test.js` | — |
| Live captions | — | captions | `player-live-captions-chrome.test.js` | — |
| Mini player while you browse | — | Live's own | `mini-player-chat-embed-chrome.test.js` | — |
| Picture in picture, out of the browser | — | Live's own | `stream-pip-popout-chrome.test.js` | — |
| Pop-out player | — | Live's own | `stream-popout.test.js`, `popout-stage-chrome.test.js` | — |
| Audio only | — | Live's own | `audio-only-chip.test.js` | — |
| Vertical stage, the box takes the picture's shape | — | Live's own | `player-shape.test.js`, `live-shape.test.js` | — |
| Two players on one stage | — | Live's own | `stage-two-players.test.js` | — |

Not on the channel player today: a speed choice (the stream and a rewind play at 1×) and a recording page. A
recording or a clip opens on openvibe.video (`/vod/<id>`, `/clip/<id>`), whose player has used Shared's `recording` and
`clip` presets since OpenVibe.MediaHub #927.

## What the walk found

Three things Live's own bar lacks, at both widths. The walk names all three. With the switch on, Shared's timeline
closes the name and copy-link size gaps, but the track's touch-size gap remains:

- Live's rewind bar has no name for a screen reader. Shared's bar is a slider named "Seek", and it says where it is.
- Live's "Copy link to this moment" is 32 px on a touch screen (28 px with a mouse). Shared's is 44 px.
- Live's rewind bar is 4 px tall (7 px on touch), and even its padded touch area is below 44 px. Shared's track is 28 px today and still needs a 44 px touch target.

## The shared row and bar (LIVE_SHARED_PLAYER)

With the switch on, the row of buttons is openvibe-shared `player.js`, laid over Live's own picture, and the rewind bar
is Shared's timeline in that row (`OVPlayer.create(video, { preset: 'live', controls: { player: { inPlace, live, mount,
fullscreen, buttons }, timeline: { ranges, seek, playhead, thumbAt, shareUrl, onShare } } })`, openvibe-shared
4.576.0): its play, mute, volume and full screen (the stage with the chat), its bar with the clock and the hover picture
under the pointer, Previous and Next moment, Copy link to this moment and Go live, and Live's own buttons (time behind
live, watching now, time live, stats, robot, chat, clip) in its slot, in Live's order. It is the one slim row of
`ov-player-row.js`: what does not fit goes into its More (⋯), the same buttons, so a press does what it did. The last
column of the table names what a viewer presses then. It sits where Live's row and bar were, and shows and fades with
the overlay. Live's row and bar stay until the shared ones are drawn, so the first press is never later.

- **Switch:** the site setting `live_shared_player` (Admin, Settings), else `LIVE_SHARED_PLAYER` in the environment:
  `off` (the default), `owner` (the site's owner only), `staff` (the owner, admins and global mods) or `on`
  (everyone). Who is who comes from the signed-in account on the server, never from the page's address. No release and no restart to turn it on or
  off again. The channel answer carries it as `shared_player` (`server/streaming/shared-player.js`).
- **Live's rewind feeds the bar** (`public/js/stream-player-shared.js`): the bar's clock is the wall clock, the
  verified stream start plus stream seconds. Its ranges are Live's earlier parts and the recording up to what can be
  landed in (`dvr-time.js`: the recording's end, or live when it is that close); its live edge is Live's smooth edge;
  its marks are Live's highlights (`_dvrMarkerRows`). The moving ends are whole seconds, so a new timeline (and a new
  drawing of the bar) comes at most once a second; while nobody sees the bar, Live's once-a-second tick leaves it as it
  is (a playing picture still brings it the newest).
- **Every seek is Live's:** a press, a drag, Previous or Next moment, Start and the slider's Home and End go to Live's
  seek (`_dvrSeekStream`, the same as a press on Live's bar: the part that holds the moment, the recording or live).
  Go live is Live's `jumpToLive`. Where the bar shows the picture is read from Live (`playhead`), so a rewind into an
  earlier part, a reconnect that makes a new part, and both ingest methods keep the viewer's place.
- **The keys are Live's:** ← and → on the player or on the bar's slider rewind 10 s from live, then 5 s, and go 5 s on
  (`_dvrKey`), not the slider's own 10 s steps.
- **Hover pictures** are Live's own, through the one resolver Live's bar uses (`thumbAt` → `_dvrFramesCell`, from
  the recording part's own zero): never a still from across a gap inside the recording or for a snapshot whose ranges
  are confirmed empty, the newest still at the live end, the 640 px still while paused, and only a picture that has
  loaded (Live keeps which loaded). Where there is none (still loading, failed, none near, an earlier part) the time
  shows alone with no box (`emptyPicture: 'time'`), as on Live's bar; when a picture loads or fails, or a new frames
  answer comes, the open preview is drawn again in place (`timeline.repaintPreview()`), so it comes in without the
  pointer moving and nobody sees an empty box over the bar.
- **The moment link** is Live's (`?t=<ISO>`, `_dvrShareMoment`): the moment the picture shows, on the verified clock.
  Until the server has said when the stream started, the button is off and says why, nothing is copied, and the
  bar's own `shareUrl` is empty (never the bare page address). A copy the browser refuses says "Could not copy link"
  in the button's words, as Live's own button does.
- **The bar's place is right the moment the controls wake** (a pointer, a touch, a key: `ov-player-bar-wake`), not
  on the next once-a-second tick, and the bar is drawn again only when its timeline is a new one (never under a finger
  for nothing); a timeline that went away (nothing to rewind) is asked for again in full when the rewind comes back.
- **Still Live's:** the picture and its methods, reconnecting, the parts and their seams, the "Reconnecting" card over
  a gap, the mini player, picture in picture, the pop-out player, the highlights reel, the vertical stage and two
  players on one stage. So are the sound rules: a press on the shared play keeps a pause over a reconnect, the shared
  mute and volume are kept as the person's, the first press with the sound held back turns it on, and Live's "Tap for
  sound" is the only one. A press on the picture does what it does today (no click to pause, double tap to seek or
  double click to full screen).
- **Left out of the shared bar:** Catch up (a speed: Live's rewind plays at 1×) and the bar's own "behind" words: Live's
  time behind live stays in the row, since Shared's line of times steps out on a phone.
- **No rewind, no bar:** a stream without a recording, or whose recordings are hidden, has no rewind (`dvrState.active`
  stays off), so neither bar shows, with the switch on or off.
- **A JSMpeg canvas keeps Live's row and bar**, and so does a shared release before 4.571.0 (it would wrap the picture).
  A shared core that loads but brings no `OVPlayer` is a failed load: Live's row stays, and a later turn on starts
  again.
- **Fetched only when on:** the shared row's code is `public/js/stream-player-shared.js`, which `stream-player.js` asks
  for only with the switch on. With it off, and in every embed and pop-out, it costs no byte, and Live's row and bar
  are as they were.
- **A phone held sideways with its chat open** (the picture 492 px wide at 878x321, 414 at 740x300): the one row
  folds into More what does not fit, as at 320 and 390 px.
- **A vertical stage on a phone:** the controls sit under the channel line, so More opens down over the picture.
- **The volume at 380 px and less:** Shared leaves it to the phone's own buttons (`player.css`); Mute stays in the row.

`test/player-controls-walk-chrome.test.js` walks both: switch off and on, at 390, 878x321, 740x300 (a phone held
sideways, and both again with the chat open) and 1280 px, and with the switch on at 320 px too, live, rewound, on a
vertical stage and full screen, opening More for what is in it. `test/player-shared-bar-chrome.test.js` plays the
shared bar against Live's rewind at 390 and 1280 px: the parts, a highlight, the hover pictures, the moment link, Go
live, a reconnect while rewound, no rewind and a JSMpeg canvas. The DVR tests that drive Live's bar by its ids run
with the switch on too, driving the shared bar by its own classes (`test/helpers/shared-bar.js`;
`OV_SHARED_PLAYER_MODES=off|on` runs one of the two): `dvr-seek-chrome` (real hls.js: a press lands within 1 s, 96 %
goes to the newest playable moment, a press on controls still fading in only shows them, the end goes live),
`dvr-moment-chrome`, `player-dvr-preview-chrome`, `player-dvr-highlights-chrome`, `live-dvr-frames-chrome` and
`player-bar-before-sound-chrome`.

## Before the switch is on for everyone

What still speaks against `on`, to check off one by one (the owner turns it on; nothing here does):

- [x] The DVR tests that drive Live's bar by its ids (`dvr-seek-chrome`, `dvr-moment-chrome`,
  `player-dvr-preview-chrome`, `player-dvr-highlights-chrome`, `live-dvr-frames-chrome`,
  `player-bar-before-sound-chrome`: the bar takes presses before the tap for sound) run with the switch on as well
  as off, at full strength: a moment with no picture shows the time alone with no box, a finger's preview ends at
  least 24 px above the finger, and no painted frame shows an empty picture box (`test/helpers/shared-bar.js`).
- [x] The playback rig, HLS, FLV and JSMpeg: hide, drop and freeze come back no slower with the switch on (the table
  below).
- [x] The playback rig for WebRTC, on local sources only (`scripts/playback-rig-webrtc.js`, the table below): start,
  hide and show, a 5 s network drop, a freeze, a quality change, picture in picture, full screen, mute and volume are
  the same or better with the switch on.
- [x] Six readers' findings on #2148 (below): repaired in Live, or checked.
- [x] At 320 and 390 px (also with the chat open), a phone held sideways (also with the chat open), 1280 px, a vertical
  stage, full screen and under a robot's stage with a game: no control outside the picture, none over another, each
  reached by a press, 44 px on touch, and reached by Tab (walk above). Two players on one stage is the robot game
  (`stage-two-players.test.js`, server side); on the picture it is the robot's stage layer, walked here.
- [ ] Shared's line of times keeps a "behind live" readout on a phone, so Live's own `−0:42` can leave the row.
- [ ] Shared's bar names a part's own gap reason (Live's "Reconnecting" card stays until then), and its hover
  pictures cover earlier parts once Live's frames answer has them.
- [ ] The `owner` setting has been on for the owner for a week of real streams with no report against it (then
  `staff`, then `on`).
- [x] openvibe-shared's three items below are released (4.580.0) and the pin takes them (4.586.0): Live passes
  `emptyPicture: 'time'`, repaints the preview when a picture loads or fails, and the two checks are back to full
  strength.

### The playback rig, the switch on against today's

Run 2026-12-29, two rounds each: the time until the picture moves again after the page is shown. The rig's probe
watches for 1.2 s, so 1.2 s means moving at the first look. Hidden with the sound on, every run kept playing in both
versions. The rig is tools `playback-rig` (`rig2.js`, `matrix.sh`) in a scratch copy: "new" is this branch's
`public/js` and its openvibe-shared pin, with `shared_player: true` forced into the channel answer; "today's" is the
page as served. Chrome runs on a virtual display, the sources are local (an ffmpeg HLS stream, the rig's FLV server
and JSMpeg relay), and the chat socket is refused. A JSMpeg canvas keeps Live's own row with the switch on (by
design), so its rows show that the switch costs that path nothing.

| Method | Scenario | Today (switch off) | Switch on | Row on |
| --- | --- | --- | --- | --- |
| HLS | hide (sound on) | 1.2 s, 1.2 s | 1.2 s, 1.2 s | shared |
| HLS | hide (muted) | 1.2 s, 1.2 s | 1.2 s, 1.2 s | shared |
| HLS | drop (20 s offline) | 1.2 s, 1.2 s | 1.2 s, 1.2 s | shared |
| HLS | freeze (20 s) | 1.2 s, 1.2 s | 1.2 s, 1.3 s | shared |
| FLV | hide (sound on) | 1.2 s, 1.2 s | 1.2 s, 1.2 s | shared |
| FLV | hide (muted) | 1.2 s, 1.2 s | 1.2 s, 1.2 s | shared |
| FLV | drop (20 s offline) | 1.2 s, 1.2 s | 1.2 s, 1.2 s | shared |
| FLV | freeze (20 s) | 1.2 s, 1.2 s | 1.2 s, 1.2 s | shared |
| JSMpeg | hide (sound on) | 1.2 s, 1.2 s | 1.2 s, 1.2 s | Live's own |
| JSMpeg | hide (muted) | 1.2 s, 1.2 s | 1.2 s, 1.2 s | Live's own |
| JSMpeg | drop (20 s offline) | 1.2 s, 1.2 s | 1.2 s, 1.2 s | Live's own |
| JSMpeg | freeze (20 s) | 1.2 s, 3.6 s | 1.2 s, 1.2 s | Live's own |

### The playback rig for WebRTC, the switch on against off

Run 2026-12-29, two rounds each, with `node scripts/playback-rig-webrtc.js` (`MEDIASOUP_WORKER_BIN` names a mediasoup
worker when the installed mediasoup has none). Everything runs in a network of its own with loopback only (`unshare
-rn`), so nothing in it can reach production: Live from this branch with its own mediasoup and a throwaway PGlite
database, one streamer, a WHIP publisher (a tab of a real Chrome with its fake camera and microphone, 1280x720) and
the real channel page in a second tab of the same Chrome on a virtual display. "Off" is today's page, "on" the same
Live with `LIVE_SHARED_PLAYER=on`. The picture moves when frames are decoded and, in view, shown (a WebRTC picture's
clock runs on with no frames, so the rig counts frames, not time); 1.2 s means moving at the first look. The drop cuts
only the viewer: its UDP is dropped (nft) and its HTTP and sockets are offline, with the tab in view. No recording
runs (no Media here), so neither rewind bar shows.

| Scenario | Switch off | Switch on | Row on |
| --- | --- | --- | --- |
| Start: page open to a moving picture | 3.5 s, 4.1 s | 3.3 s, 3.9 s | shared |
| Hide 25 s with the sound on, then show | 1.2 s, 1.2 s (played while hidden) | 1.2 s, 1.2 s (played while hidden) | shared |
| Hide 25 s muted, then show | 1.2 s, 1.2 s (played while hidden) | 1.2 s, 1.2 s (played while hidden) | shared |
| Network drop (5 s) | 3.6 s, 3.6 s | 2.4 s, 2.4 s | shared |
| Freeze (20 s, hidden) | 18.1 s, 16.8 s | 18.0 s, 18.0 s | shared |
| Quality: the camera goes 4:3, then 16:9 | 1.2 s and 1.2 s, row on the picture | 1.2 s and 1.2 s, row on the picture | shared |
| Picture in picture and back | plays in it, plays back, row answers | plays in it, plays back, row answers | shared |
| Full screen (the row's button) and back | the stage, plays, mute answers in it | the stage, plays, mute answers in it | shared |
| Mute, unmute, volume 30 %, reload | each one, 30 % kept | each one, 30 % kept | shared |

No page errors in any run. Nothing is worse with the switch on. Picture in picture is the browser's in both (its menu,
or the media session when the tab is left): Live's row has no button for it and the shared one's waits for its bar.

The freeze was slow in both, and it was Live's WebRTC viewer, not the row: after the page woke, its receive transport
went `disconnected`, then `failed` about 15 s later, and only then did the player watch again (`SFU transport failed
— re-watching`). Repaired below.

### The row on a live WebRTC stream, switch on against off (2026-12-30)

The same isolated setup as the rig above (its own network with loopback only, a throwaway PGlite, a WHIP publisher
with Chrome's fake camera), Live started with `LIVE_SHARED_PLAYER=off` and then `on`, the channel page in a real Chrome
on a virtual display at 390 (touch), 844x390 (a phone held sideways, touch), 768 and 1280 px.

- **The same with the switch on:** play and pause, mute and unmute (75 % back), the volume at 30 % kept after a reload,
  full screen by its button, picture in picture offered, the watching-now badge, time live and stats where they fit,
  clip, no sideways scroll at any width, no page errors. Every control on the picture and reached by a press, 44 px on
  touch (40 px with a mouse, as Live's own). Nothing folded into More at these widths.
- **Repaired here:** on a phone the first press on the shared row did nothing, even with the row in plain sight.
  player.js lets a press through only on a row it thinks awake, and on a phone nothing woke it (the picture's taps are
  Live's). Live's own wake (a pointer, a touch or a key on the player) now wakes the shared row too, before the press
  reaches it, so its first press works as on Live's own row, and a press on a row that has faded still only shows it
  (Live's `ovControlsWake`, for both rows). `player-bar-before-sound-chrome` fails without it.
- **The volume slider on touch** is 36 px tall with the switch on (24 px on Live's own row, sideways only). Its Mute
  button beside it is 44 px.
- **Not shown by this walk, with both switch settings:** the rewind bar and its pictures (no Media here: the Chrome tests
  above hold them at 390 and 1280), captions (no caption source here: `player-live-captions-chrome`), and the keys (the
  walk's presses did not reach the player in either setting: `player-controls-walk-chrome` holds them). The fake camera
  cannot send a portrait picture (it sent 720x720), so a portrait stream is held by `player-shape` and `live-shape`.
  After the publisher stopped, both settings showed "Getting your viewer ready" for the 9 s watched, not an offline
  card. An audio-only stream kept its row and play button in both. Live's channel player has no theatre mode and no
  quality menu, and the pop-out keeps Live's own row (the switch is never on there).
- **Seen in both, not the player:** with no network, the "You're offline" pill is dark words on a dark pill in a light
  theme.

What the row costs a phone (`bench/1229/without.js`: 390 px, touch, the CPU slowed 4x, the first 8 s, medians of 5,
milliseconds of the page's own thread). "Without the row's files" blocks `stream-player-shared.js` and
`ov-player-core.js` with the switch on, so Live's own row stays. The control loads the same page again; the gap between
it and "as it is" is the noise.

| Switch | Run | Long tasks over 50 ms | Style | Layout | Script | All tasks |
| --- | --- | --- | --- | --- | --- | --- |
| off | as it is | 816 | 1899 | 705 | 1070 | 6800 |
| off | control | 951 | 1903 | 695 | 1126 | 6885 |
| on | as it is | 906 | 2004 | 652 | 1099 | 6732 |
| on | control | 781 | 1983 | 691 | 1063 | 6810 |
| on | without the row's files | 701 | 1829 | 705 | 1004 | 6587 |

Within the on run the row costs 150 to 175 ms of style, 60 to 95 ms of script and 145 to 225 ms of all tasks over 8 s,
a little more than the noise (20 ms of style, 85 ms of all tasks). Between the two runs the difference stays within the
noise.

### A wake: the picture back at once (2026-12-29)

What the rig's page said (`OV_RIG_LOG=1`): while the page was frozen the server dropped its signaling socket, and with
the socket it drops the viewer's transport (`handleDisconnect` in `server/streaming/broadcast-server.js`). Back in front
the player opened a new socket at once, but its old transport still said `connected`, so nobody asked to watch until ICE
gave up on it.

Now a wake looks once at the facts (`OVWake.wakeAction` in `public/js/ov-wake.js`, since 12-30): back in front,
resumed after a freeze, restored from the back-forward cache, the network back, or a gap between two of its 2 s ticks
of more than 8 s (a sleep that sends no event). A transport whose socket closed, or one that is not connected, is
watched again now. One that says `connected` gets about 1 s for packets or decoded frames to arrive, and none arriving
is watched again. It is the player's own watch again, at most one a wake (two events of the same wake are one), never
beside one under way, and after it the usual back-off goes on. A paused player, the past (DVR), an ended stream and a
hidden page are left alone, so background listening is untouched. The switch is not involved: the same in both.

| Freeze (20 s, hidden), `node scripts/playback-rig-webrtc.js both freeze 2` | Switch off | Switch on |
| --- | --- | --- |
| Before | 18.1 s, 18.0 s | 18.0 s, 18.0 s |
| After | 1.2 s, 2.4 s | 1.2 s, 2.4 s |

1.2 s is moving at the rig's first look (it watches for 1.2 s); 2.4 s is its second, when the fresh transport's first
keyframe took about 2 s. After the change, hidden 25 s with the sound on or muted is still 1.2 s and played while
hidden, and the 5 s drop is 2.4 s (no extra watch in either: the look found media arriving). The other methods have
no such wait: on the tools playback rig a 20 s freeze came back in 1.2 s on HLS and FLV, and 1.2 s or 3.6 s on JSMpeg
(the table above), so they are unchanged. `test/player-wake.test.js` walks the rule.

### The same after a sleep in the embed and the popout (2026-12-30)

The player other sites embed (`/embed/@name`, `server/streaming/channel-embed.js`) and the popout load
`stream-player.js` without `ov-playback-life.js`, so neither heard a wake, and the player's own fallback took a
transport lost with its socket for a good one: an embedded picture stood still until ICE gave up, as the site's did
before. Whole, the life module would have added 1,352 bytes brotli to the embed's 39,137 (cap 39 KB, 39,936). The
embed needs only the wake: the page's return and its network, the tick gap, the socket guard and the rule. That part is
now its own file, `public/js/ov-wake.js` (869 bytes brotli), which both load: the site before `ov-playback-life.js`,
which builds the phone's media controls on it, and the embed and the popout alone. The player's fallback is gone with
it (one rule, in one place), so the embed's scripts are 39,917 bytes and the cap is unchanged.

Three more, from #2154's review:

- **One ask, never both:** on a media plane a transport lost with its socket may still be held for this page. A wake
  then only lets the new socket ask for it back (`wakeAction` says `take-back`); it used to reset `watchSent` too, so
  the welcome sent a watch first, which could beat the answer and turn a seamless take-back into a rebuild.
- **Left alone means left alone:** a wake that decides nothing is to be done (paused, the past, ended, hidden) sends no
  watch and looks at nothing. A dead socket still opens again, so a paused viewer's play later finds one.
- **A picture's frames decide:** the look counted every packet, so a frozen picture whose sound went on counted as
  arriving. Now decoded frames decide when there is a picture, packets only when there is only sound or the streamer's
  camera is paused (`OVWake.arrived`).
- **Hidden is the site's rule only:** the site's page sends no watch and opens no new socket while it is behind another
  app; its return does both (`OVPlaybackLife.hidden`, since 12-10). The embed and the popout keep playing and asking
  while hidden, as before: an OBS browser source says it is hidden while it is in neither program nor preview, and a
  popout made ready in a scene that is not on yet would have been black at the cut (`test/stream-offer-consumer.test.js` 11).

`test/media-plane-take-back-chrome.test.js` runs the embed's scripts (dvr-time, ov-wake, the player) in real Chrome
against a fake signaling server:

| A wake (the network back) | Before (main) | After |
| --- | --- | --- |
| The embed, the socket dead, no media plane | no new socket and no watch in 2.5 s (it waited for its back-off, then for ICE) | watched again 3 ms after the wake |
| The site, the socket dead, a media plane holds the transport | the take-back and a watch | the take-back alone |
| A paused viewer, the transport not connected | a watch | nothing |

The rig's freeze row (`OV_RIG_PAGE=embed node scripts/playback-rig-webrtc.js off freeze 2`, the page as before) was not
run for this change: this PC's mediasoup has no worker binary.

### A weak device: the page makes room (2026-12-30)

One viewer froze again and again for over an hour while everything arrived (`packetsLost=0 framesReceived=11254
framesDecoded=5235 framesDropped=2214`, Chrome 159): the device could not keep up, and the keyframe asks and new
transports the player made could not help. The player's watch (`public/js/ov-viewer-health.js`, `deviceCase`) now
tells the two apart from the decoder's counts over ten seconds: more than a third of the pictures dropped or not
decoded, with nothing lost, is the device (the dropped are not added to the undecoded: Chrome drops before the decoder,
so they are the same pictures). Ten whole seconds with nothing decoded at all is not a slow device but a decoder waiting
for a keyframe: the watch lets go and the usual cure runs. Then the player asks for no keyframe and no new transport, its reports say
`cause=device`, and the server logs it so but does not count it as one of ours (`live_viewer_freezes_total{hold="device"}`).
The page makes room instead, one step every ten seconds that the one before did not help: Calm and lite on this page
only (the person's Motion setting stays as it is) with no glass blur and no motion in chat, then the other muted videos
on the page pause. How far it went is kept for this visit (sessionStorage `ov_room`) and given back after five minutes
of a device that keeps up, watched the whole time (behind another app, off screen or waiting for the source, the
five minutes start again). A device that keeps up sees nothing change. No viewer stream has a smaller picture yet, so
there is no third step.

The verdict belongs to the device, not to one transport, so it stays when a fresh transport takes over; the watch then
asks that transport's own `onScreen` (the player's answer is tied to its transport, and the first one's says "not on
screen" for ever once another carries the picture, which also kept the stuck-picture re-attach off after every swap).
A fresh transport that has not shown a frame is recovered as usual and is not reported as `cause=device`. A freeze keeps
the cause it began with (as it keeps `fresh`): a start-up freeze whose first frame comes just before the report is still
ours, and a device freeze is reported as the device's only while the device's verdict stands.

A step of room is judged on the ten seconds after it, but the counts are not cleared: they are also what lets the
verdict go, so a decoder that stops is asked for a keyframe ten seconds after its last decoded picture, step or no
step. When the page is given back, Motion is what the person's setting says then (the Shared loader's display
setting), not what the page showed before: a person who chose Calm while the room was on keeps Calm.

The rig's row for it is `node scripts/playback-rig-webrtc.js off weak 1` (chat busy, drawn pictures a second at full
speed and at 6x CPU slowdown, before and after the room). It was not run for this change: this PC's mediasoup has no
worker binary.

### What #2148's readers found

- **An empty timeline was kept:** a rewind that went away and came back the same to the second drew no shared bar
  (the cached key stayed). Repaired: the key goes with the timeline.
- **Hover pictures ignored the snapshot's own ranges:** a moment in a gap of a restarted recording could show a still
  from across the gap, and a snapshot with confirmed-empty ranges still showed pictures. Repaired: the shared bar asks
  Live's own resolver (`thumbAt`), which also brings the live end's newest still, the paused 640 px still and "a picture
  that failed is no picture" (`player-dvr-preview-chrome`, `live-dvr-frames-chrome`, `player-bar-before-sound-chrome`
  fail without it).
- **A frames answer without pictures was kept for the whole visit:** after its five retries (2 s … 60 s) a "pending"
  answer was never asked again, so a recording whose stills came later had no hover pictures until a reload. Repaired
  in `stream-player.js`: once the retries are spent, the 20 s rewind poll asks again (`player-dvr-frames-part`).
- **A wake left the place a second old:** Live's bar was redrawn at once, the shared one on the next tick. Repaired
  (`player-dvr-highlights-chrome`: Next is on the moment the viewer rewinds).
- **`shareUrl` fell back to the bare page address:** today's copy goes through Live's `onShare`, but a release that
  copied `shareUrl` would have shared a link with no moment. Repaired: it is empty without the verified clock.
- **Marker names as HTML?** Checked in ov-timeline 4.577.0: a mark's name goes in `title`, the preview's in
  `textContent`. Text only.

### For openvibe-shared (all three released in 4.580.0 and used since 4.586.0)

1. `ov-timeline.js` preview: a moment with no picture keeps the 168 px glyph box (`.ovtl-thumb.is-empty`, `display:
   grid`). Live's bar shows the time alone where no picture is near or one failed to load. Asked: an option to leave
   the box out when `thumbAt`/`framesAt` gives no cell (e.g. `emptyThumb: 'none'`).
2. `ov-timeline.js` `fitPreview` on touch: inside the player wins over the 24 px above the finger. On a 390 px phone
   (player 219 px tall, preview 130 px) it lowers the preview by `ceil(over)` and it ends 22.6 px above the finger.
   Asked: on touch, take the smaller steps (`is-small`, `is-tight`) before coming under 24 px.
3. `ov-timeline.js` preview and `thumbAt`: Shared paints a cell as a CSS background without knowing whether it loads.
   Live answers "no picture" for one it knows failed, but a picture still loading when painted that then fails stays
   until the pointer moves. Asked: a way for the host to repaint the open preview (`tl.repaintPreview()`), or a
   `thumbAt` that may answer with a promise.
