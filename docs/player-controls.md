# The live player's controls

Everything a viewer can do with the channel's player today, at 390 and 1280 px. This is the list the move to the one
shared player (openvibe-shared `ov-player-core.js`, plan-one-player §4–5 step 4) must keep: nothing on it may go away.
`test/player-controls-walk-chrome.test.js` reads the table below. For every row with a selector it walks the control
on the real channel page in Chrome, live, rewound, on a vertical stage and full screen, at 390 px, on a phone held
sideways (878x321, 740x300) and at 1280 px, with Live's own row and with the shared one (the last column): the control
is there, it is on the video (not below it), it has a name a screen reader says, it is at least 44 px tall on a touch
screen, and a press reaches it (nothing covers it). Nothing below the player moves when the controls show. A row with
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

Two things Live's own bar lacks, at both widths. The walk lets only these two through, and only with the switch off.
With the switch on the bar is Shared's timeline, and the walk demands both:

- Live's rewind bar has no name for a screen reader. Shared's bar is a slider named "Seek", and it says where it is.
- Live's "Copy link to this moment" is 32 px on a touch screen (28 px with a mouse). Shared's is 44 px.

## The shared row and bar (LIVE_SHARED_PLAYER)

With the switch on, the row of buttons is openvibe-shared `player.js`, laid over Live's own picture, and the rewind bar
is Shared's timeline in that row (`OVPlayer.create(video, { preset: 'live', controls: { player: { inPlace, live, mount,
fullscreen, buttons }, timeline: { ranges, seek, playhead, framesAt, shareUrl, onShare } } })`, openvibe-shared
4.576.0): its play, mute, volume and full screen (the stage with the chat), its bar with the clock and the hover picture
under the pointer, Previous and Next moment, Copy link to this moment and Go live, and Live's own buttons (time behind
live, watching now, time live, stats, robot, chat, clip) in its slot, in Live's order. It is the one slim row of
`ov-player-row.js`: what does not fit goes into its More (⋯), the same buttons, so a press does what it did. The last
column of the table names what a viewer presses then. It sits where Live's row and bar were, and shows and fades with
the overlay. Live's row and bar stay until the shared ones are drawn, so the first press is never later.

- **Switch:** the site setting `live_shared_player` (Admin, Settings), else `LIVE_SHARED_PLAYER` in the environment:
  `off` (the default), `owner` (the site's owner only) or `on` (everyone). No release and no restart to turn it on or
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
- **Hover pictures** are Live's frames answer for the recording part, from that part's own zero (`framesAt`); over an
  earlier part the bar shows the time alone, as Live's does.
- **The moment link** is Live's (`?t=<ISO>`, `_dvrShareMoment`): the moment the picture shows, on the verified clock.
  Until the server has said when the stream started, the button is off and says why, and nothing is copied.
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
live, a reconnect while rewound, no rewind and a JSMpeg canvas.

## Before the switch is on for everyone

What still speaks against `on`, to check off one by one (the owner turns it on; nothing here does):

- [ ] The DVR tests that drive Live's bar by its ids (`dvr-seek-chrome`, `dvr-moment-chrome`,
  `player-dvr-preview-chrome`, `player-dvr-highlights-chrome`, `live-dvr-frames-chrome`,
  `player-bar-before-sound-chrome`: the bar takes presses before the tap for sound) run with the switch on as well
  as off.
- [ ] The playback rig (tools `playback-rig`, `matrix.sh` with the switch on in the page) shows hide, drop and freeze
  no slower than with it off, for HLS, FLV, JSMpeg and WebRTC.
- [ ] Shared's line of times keeps a "behind live" readout on a phone, so Live's own `−0:42` can leave the row.
- [ ] Shared's bar names a part's own gap reason (Live's "Reconnecting" card stays until then), and its hover
  pictures cover earlier parts once Live's frames answer has them.
- [ ] The `owner` setting has been on for the owner for a week of real streams with no report against it.
