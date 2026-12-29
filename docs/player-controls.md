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
| Rewind bar | `#dvr-progress-bar` | timeline | `dvr-seek-chrome.test.js` | the same |
| Clock under the pointer | `#dvr-preview` | timeline | `player-dvr-preview-chrome.test.js` | the same |
| Hover pictures | — | timeline | `live-dvr-frames-chrome.test.js`, `player-bar-before-sound-chrome.test.js` | — |
| Previous and next highlight | — | timeline | `player-dvr-highlights-chrome.test.js` | — |
| Copy link to this moment | `#dvr-share-btn` | timeline | `dvr-moment-chrome.test.js` | the same |
| Time behind live | `#dvr-time-display` | timeline | `player-live-clock.test.js` | the same |
| "LIVE": back to live | `#dvr-live-btn` | timeline | `dvr-seek-chrome.test.js` | the same |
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

Two things today's bar lacks, at both widths. Shared's timeline already has both, so they go away when the bar moves
to it. The walk lets only these two through:

- The rewind bar has no name for a screen reader. Shared's bar is a slider named "Seek", and it says where it is.
- "Copy link to this moment" is 32 px on a touch screen (28 px with a mouse). Shared's buttons are 44 px.

## The shared row (LIVE_SHARED_PLAYER)

With the switch on, the row of buttons under the rewind bar is openvibe-shared `player.js`, laid over Live's own
picture (`OVPlayer.create(video, { preset: 'live', controls: { player: { inPlace, live, mount, fullscreen, buttons } } })`,
openvibe-shared 4.571.0): its play, mute, volume and full screen (the stage with the chat), and Live's own buttons (time
behind live, LIVE, watching now, time live, stats, robot, chat, clip) in its slot, in Live's order. The last column of
the table names what a viewer presses then. It sits where Live's row was, at the same height, and shows and fades with
the overlay. Live's row stays until the shared one is up, so the first press is never later.

- **Switch:** the site setting `live_shared_player` (Admin, Settings), else `LIVE_SHARED_PLAYER` in the environment:
  `off` (the default), `owner` (the site's owner only) or `on` (everyone). No release and no restart to turn it on or
  off again. The channel answer carries it as `shared_player` (`server/streaming/shared-player.js`).
- **Still Live's:** the picture and its methods, reconnecting, the rewind bar, the keys, the mini player, picture in
  picture, the pop-out player, the vertical stage and two players on one stage. So are the sound rules: a press on the
  shared play keeps a pause over a reconnect, the shared mute and volume are kept as the person's, the first press with
  the sound held back turns it on, and Live's "Tap for sound" is the only one. A press on the picture does what it does
  today (no click to pause, double tap to seek or double click to full screen).
- **A JSMpeg canvas keeps Live's row**, and so does a shared release before 4.571.0 (it would wrap the picture).
- **Fetched only when on:** the shared row's code is `public/js/stream-player-shared.js`, which `stream-player.js` asks
  for only with the switch on. With it off, and in every embed and pop-out, it costs no byte.
- **A phone held sideways with its chat open** (the picture 492 px wide at 878x321, 414 at 740x300): both rows leave
  out the time live, as a narrow phone does, and wrap rather than run past the picture's edge.
- **Waiting for the shared rewind bar:** the shared row's own time, speed and picture in picture are hidden; the
  `timeline` part (with `seek` and `playhead` for Live's parts) takes the bar's place next.

`test/player-controls-walk-chrome.test.js` walks both: switch off and on, at 390, 878x321, 740x300 (a phone held
sideways, and both again with the chat open) and 1280 px, live, rewound, on a vertical stage and full screen.
