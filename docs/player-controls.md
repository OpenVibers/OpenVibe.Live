# The live player's controls

Everything a viewer can do with the channel's player today, at 390 and 1280 px. This is the list the move to the one
shared player (openvibe-shared `ov-player-core.js`, plan-one-player §4–5 step 4) must keep: nothing on it may go away.
`test/player-controls-walk-chrome.test.js` reads the table below. For every row with a selector it walks the control
on the real channel page in Chrome, live and rewound, at both widths: the control is there, it is on the video (not
below it), it has a name a screen reader says, it is at least 44 px tall on a touch screen, and a press reaches it
(nothing covers it). Nothing below the player moves when the controls show. A row with no selector is proved by the
tests it names, and the walk checks that those test files exist.

"Shared part" is the part of the shared player that has the same control: `player` (player.js), `prefs`
(player-prefs.js), `captions` (ov-captions.js), `timeline` (ov-timeline.js with ov-seek-preview.js), `float`
(ov-float.js). "Live's own" means Shared has nothing for it yet.

| Control | On the page | Shared part | Proved by |
| --- | --- | --- | --- |
| Play and pause | `#btn-play-pause` | player | `player-bar-before-sound-chrome.test.js` |
| Mute | `#btn-volume` | player | `player-bar-before-sound-chrome.test.js` |
| Volume | `#volume-slider` | player | `phone-volume.test.js` |
| Volume and mute kept, also across sites | — | prefs | `player-prefs-live.test.js` |
| "Tap for sound", volume keys turn the sound on | — | player | `player-bar-before-sound-chrome.test.js` |
| Rewind bar | `#dvr-progress-bar` | timeline | `dvr-seek-chrome.test.js` |
| Clock under the pointer | `#dvr-preview` | timeline | `player-dvr-preview-chrome.test.js` |
| Hover pictures | — | timeline | `live-dvr-frames-chrome.test.js`, `player-bar-before-sound-chrome.test.js` |
| Previous and next highlight | — | timeline | `player-dvr-highlights-chrome.test.js` |
| Copy link to this moment | `#dvr-share-btn` | timeline | `dvr-moment-chrome.test.js` |
| Time behind live | `#dvr-time-display` | timeline | `player-live-clock.test.js` |
| "LIVE": back to live | `#dvr-live-btn` | timeline | `dvr-seek-chrome.test.js` |
| Keys: ← rewinds 10 s, then 5 s; → goes 5 s on | — | Live's own | `player-controls-walk-chrome.test.js`, `player-dvr-parts.test.js` |
| Watching now | `#viewer-count-badge` | Live's own | `player-controls-fit.test.js` |
| Time live (not on a phone) | `#uptime-badge` | Live's own | `player-controls-fit.test.js` |
| Stream stats (not on a phone) | `#btn-stats` | Live's own | `player-controls-fit.test.js` |
| Clip | `#btn-clip` | Live's own | `player-controls-fit.test.js` |
| Full screen, with chat beside it | `#btn-fullscreen` | Live's own | `fullscreen-fallback.test.js` |
| Robot controls (a channel with a robot) | — | Live's own | `player-bar-before-sound-chrome.test.js` |
| Live captions | — | captions | `player-live-captions-chrome.test.js` |
| Mini player while you browse | — | Live's own | `mini-player-chat-embed-chrome.test.js` |
| Picture in picture, out of the browser | — | Live's own | `stream-pip-popout-chrome.test.js` |
| Pop-out player | — | Live's own | `stream-popout.test.js`, `popout-stage-chrome.test.js` |
| Audio only | — | Live's own | `audio-only-chip.test.js` |
| Vertical stage, the box takes the picture's shape | — | Live's own | `player-shape.test.js`, `live-shape.test.js` |
| Two players on one stage | — | Live's own | `stage-two-players.test.js` |

Not on the channel player today: a speed choice (the stream and a rewind play at 1×) and a recording page. A
recording or a clip opens on openvibe.video (`/vod/<id>`, `/clip/<id>`), whose player has used Shared's `recording` and
`clip` presets since OpenVibe.MediaHub #927.

## What the walk found

Two things today's bar lacks, at both widths. Shared's timeline already has both, so they go away when the bar moves
to it. The walk lets only these two through:

- The rewind bar has no name for a screen reader. Shared's bar is a slider named "Seek", and it says where it is.
- "Copy link to this moment" is 32 px on a touch screen (28 px with a mouse). Shared's buttons are 44 px.

## Why the controls are still Live's own

`OVPlayer.create(box, { preset: 'live' })` can't drive this player yet (openvibe-shared 4.567.0):

- **The bar seeks the `<video>` itself.** The `timeline` part always calls `tl.bindVideo(video)`, which sets
  `currentTime`. A live picture is a WebRTC stream, HLS, FLV or JSMpeg, and a rewind changes the video's source: the
  recording's playlist, or an earlier part's own recording, each with its own zero. Live needs the part to hand the seek
  to the host and let the host say where the playhead is.
- **The bar goes after the `<video>` or in place of player.js's scrubber.** Live's bar sits in the overlay on the
  picture, above its buttons. The part needs a place to mount.
- **player.js wraps the `<video>` in `.ov-player` and draws its own buttons.** The mini player and picture in picture
  move that same `<video>`, the shape watcher measures it, and JSMpeg draws on a canvas, not a video. There is no place
  for Live's buttons (watching now, time live, stats, robot, chat, clip), and full screen takes `.ov-player`, not the
  box that holds the chat beside the picture. Its keys (J/L, 0–9) and its stall guard step `currentTime`, which on a
  live stream means nothing or jumps inside the HLS window.
- **The prefs part plays the person's saved speed.** A speed kept from a recording on openvibe.video (1.5×, say) would
  be put on the live picture, where HLS runs into the live edge and stalls. A live preset needs the speed for a rewind
  only, and 1× at the live edge.
