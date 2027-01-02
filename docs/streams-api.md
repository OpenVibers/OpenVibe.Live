# Stream slots API

Everything the Go live screen does is an API call: list your slots, make one, change its title or settings, get its
server and key, ask for title ideas, see its past streams, and end a stream. A phone app, a bot or a tool of your own
goes live the same way the page does.

A **slot** is one stream of yours. It holds the title, the link (`openvibe.live/@you/<slug>`), how it goes out (your
browser, OBS over RTMP, WHIP or FFmpeg), its restreams and its recording settings. Each slot has its own stream key.

## Signing in

Send `Authorization: Bearer <token>` with every call.

- The token is an OpenVibe.Network sign-in, or an API token made under Settings → API tokens (see
  [API tokens](api-tokens.md)).
- An API token needs the `read` scope for reads and the `stream` scope for changes.
- `GET …/profile` answers with the slot's `stream_key`. A token that can read it can publish to the slot, so keep that
  token as safe as the key itself.

Every path below starts with `https://openvibe.live/api/streams`.

In JavaScript, [`openvibe-sdk/live`](https://github.com/OpenVibers/OpenVibe.SDK) wraps these calls:
`live.slots.list()`, `live.slots.create()`, `live.slots.update()`, `live.slots.profile()`, `live.slots.history()`,
`live.slots.quality()`, `live.slots.titleIdeas()`, `live.goLive()`, `live.streams.end()` and the WHIP helpers.

## Slots

| Call | What it does |
|------|--------------|
| `GET /managed` | Your slots: `{ managed_streams: [{ id, title, slug, description, is_nsfw, streaming_method, browser_mode, … }] }` |
| `POST /managed` | Make a slot: `{ title, description?, slug?, is_nsfw?, streaming_method? }` → `{ managed_stream }`. The number of slots per account is limited; the error says the limit. |
| `PUT /managed/:id` | Change a slot. Send only what changes: `title`, `description`, `slug`, `is_nsfw`, `streaming_method` (`browser`, `rtmp`, `whip`, `cli`), `browser_mode` (`camera`, `camera_only`, `mic_only`, `screen`), `default_vod_visibility` and `default_clip_visibility` (`public`, `unlisted`, `private`), `slot_vod_recording_enabled`, `slot_clip_recording_enabled`, `slot_clip_notify_enabled` (`1` or `0`), `unlisted` (`true` or `false`: only `/@you/<slot>` shows it; it is on no list, nobody is notified and no AI looks at it or titles it, while restreams and chat keep going; an unlisted slot with no `slug` gets one nobody can guess in the same write, and an empty `slug` keeps the one it has; a save whose name cannot be written fails and changes nothing), `weather_zip` and `weather_detail`. |
| `PUT /managed/:id { bot }` | The robot this slot's stream shows: `"channel"` (the channel's robot, the default), `"none"`, or one of your OpenVibe.Bot robots (`"rob_…"`). Two slots can show two robots at once; chat's `!forward` and `!say` drive the robot the live stream shows (the channel's own when several streams show different ones and it is among them). Your own reading of the slot carries it as `bot_attach` (`null` = the channel's, `{ "robot_id": null }` = none). |
| `PUT /managed/:id { encoder_captions }` | Captions for a stream from OBS or another encoder: `true` or `false` (off to begin with). With it on, the live transcript's lines go to viewers and restreams a few seconds after they are said ([how](broadcasting.md#captions-from-obs-or-an-encoder)). Only the slot's owner may change it (403 otherwise), and only the owner's reading of the slot carries it. `GET /managed` says `encoder_captions_offered` when this server has it. While its lines show, the live stream's public answer (the channel's, `GET /:id`) says `captions: true`, and players without a viewer socket hear them on `/ws/broadcast?role=captions`. |
| `GET /my-robots` | Your robots on OpenVibe.Bot, to pick from: `{ robots: [{ id, name, online }], channel_robot_id, bot_reachable }`. |
| `DELETE /managed/:id` | Delete a slot. A live slot cannot be deleted (409): end its stream first. |
| `GET /managed/:id/profile` | All of a slot in one call: the slot, its quality settings (`broadcast_settings`), its restreams, its RTMP server (`rtmp_url`), its WHIP base (`whip_url_base`) and its `stream_key`. |
| `PUT /broadcast-settings` | A slot's quality: `{ managed_stream_id, settings: { resolution: "1080", fps: "30", bitrate: 4500 } }` (the bitrate is in kbps). |
| `POST /managed/:id/regenerate-key` | A new stream key for the slot. The old one stops working at once. |
| `GET /managed/:id/history` | The slot's past streams, newest first: `{ sessions: [{ id, title, started_at, duration_seconds, peak_viewers, vod_id, … }] }` |
| `POST /managed/:id/title-ideas` | Three title ideas for the next stream, written from the slot's last streams: `{ weekday?: "Sunday", hour?: 21, title?: "what is typed now" }` → `{ titles: ["…", "…", "…"] }`. A few calls a minute at most (429 says to wait). It uses your own AI allowance, and nothing is stored. |
| `GET /ai-intro` | Whether Go live shows the AI card: `{ show }`, true only for an account that has never streamed and has not pressed Got it. When it cannot tell, 503 with `show: false`. |
| `POST /ai-intro/done` | Got it: the card does not show again for this account. It stores no AI switch; those stay where they are. |

## Going live

How a slot goes live depends on its `streaming_method`.

- **Starting a session from a slot:** `POST /` with `{ managed_stream_id, title? }` returns `{ stream, endpoint }`.
  This is what the Go live button does before your browser connects. An encoder that connects by itself starts one on
  its own.

- **WHIP:** `POST https://openvibe.live/whip/<slot id>` with the slot's key as the Bearer token and your SDP offer.
  It works from any WHIP client, including a browser page of your own. The [WHIP guide](whip.md) has the whole
  session: the endpoint, its lifecycle, errors and CORS.
- **RTMP:** point OBS, Streamlabs or IRL Pro at the slot's `rtmp_url`, with its `stream_key` as the key. The slot goes
  live when the app connects and ends when it stops. Nothing is pressed here.
- **FFmpeg / CLI:** the Go live page's "Stream from an app instead" row shows the commands for the slot, with its key.
  Most tools are simplest over RTMP or WHIP.
- **Browser:** the Go live page itself, with your camera, microphone or screen. A program that wants to publish from a
  browser uses WHIP.

`GET /mine` lists your streams, newest first. A live one has `is_live: true`, and its `id` is the stream's.

RTMP takes H.264 video. When an app sends HEVC, AV1 or VP9, the connection is closed at once, and
`GET /obs-refused` says why, for 10 minutes or until a stream of that slot runs: `{ refused: [{ managed_stream_id,
title, words }] }` (`managed_stream_id` null for your account key), `words` being one plain sentence with the way to
fix it. `GET /:streamId/rtmp-status` has the same `refused` words while it waits for your app. Only you see them.

## Ending a stream

- `DELETE /:streamId` ends a live stream. The recording is finished and kept, following the slot's recording
  settings.
- An encoder can also just stop. A WHIP client sends `DELETE` to the session URL its `POST` returned.
- A stream whose broadcaster drops stays live for five minutes, so a phone that loses signal comes back to the same
  stream.

## What this server accepts

`GET /api/v1/streaming/capabilities` is an anonymous, cross-origin capability document
(`streaming.capabilities@1`); it also supports HEAD and a read-only CORS preflight. Send no credentials. A successful
answer is public and cacheable for one minute. No descriptor is returned when the contract is unavailable or in a restore
drill. A capability is based on local service state and configured addresses, not an external reachability probe or a
promise that a particular stream is online.

**Release gate:** Live must first pin the published Contracts v0.475.0 or newer
([Live #1521](https://github.com/OpenVibers/OpenVibe.Live/pull/1521)). Before that pin this route returns a
`503` with `Cache-Control: no-store`, not an unvalidated document. Reverify this route against the actual main and
published schema after the pin lands, before announcing or consuming it.

- **Ingest:** Live's WebRTC signaling when its local SFU and signaling are ready; WHIP discovery only when the designated
  public HTTPS origin is enabled and the local WHIP handler/SFU are available; RTMP only when its local listener is up and
  a safe public ingest address is configured. WHIP's URL is a prefix: the actual publisher uses its authorized stream
  endpoint as in [WHIP ingest](whip.md). The public URL switch does not disable the legacy authorized same-site WHIP route.
  A listed RTC codec comes from the router, not a guess about a particular stream; RTMP's codec metadata is not advertised.
- **Egress:** the verified ordinary Live viewer surface is WebRTC through Live's own SFU. Per-stream availability and access
  come from separate playback discovery when available. Legacy JSMPEG and RTMP/FLV playback, agent WHEP, DVR and
  OpenRestream keep their own paths. The JSMPEG relay's local ports do not establish publicly reachable TLS or actual
  per-port tracks; an RTMP ingress listener does not establish the MSE decoder profile. Neither is promised here.
- **Transcoding:** `allowed: false` describes this advertised ordinary viewer surface. It does not describe Live's other
  jobs, such as encoding streams for external restream destinations.

**Admin diagnostic:** `GET /api/admin/streaming-capabilities` (signed-in admins only; API tokens are refused, as on every
`/api/admin` route) shows the same document's inputs per ingest kind and egress tech: whether each is advertised and, if
not, the first gate that kept it out (`reason`, such as `sfu_not_ready`, `whip_disabled` or `rtmp_not_listening`). It
answers with `Cache-Control: no-store` and the same `503` when the contract is unavailable. Unlike the public route it
still answers during a restore drill, on purpose: an operator needs the report most then. The answer says
`"drill": true`, and the public document stays a `503` all the same.

## Errors

Errors come back as `{ "error": "…" }` in plain words:

| Code | Meaning |
|------|---------|
| 400 | A field is not valid (the message says which). |
| 401 | No sign-in, or it expired. |
| 403 | Not your slot, or the token's scopes do not allow the call. |
| 404 | No such slot or stream. |
| 409 | That short link is taken on your account, or the slot is live and cannot be deleted. |
| 429 | Too many calls: wait a little. |
