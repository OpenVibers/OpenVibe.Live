# Chat System

The OpenVibe.Live chat system provides real-time messaging, moderation, and extensibility.

## Architecture

- **WebSocket server**: OpenVibe.Chat (nginx sends `/ws/chat` there) — Live runs no chat server of its own
- **REST API**: OpenVibe.Chat (nginx sends `/api/chat`, `/api/dm`, `/api/tts`, `/api/sounds` there) — moderation endpoints, message search, admin tools. Live's local `server/chat/routes.js` is retired.
- **Client**: `public/js/chat.js` — rendering, emotes, TTS, settings sync

### OpenVibe.Chat (roadmap Wave 6; live since 2026-09-23)

Chat runs in [OpenVibe.Chat](https://github.com/OpenVibers/OpenVibe.Chat) (127.0.0.1:4400) with the
same WebSocket protocol and REST paths. Live runs no chat server, and there is no switch (the
`CHAT_AUTHORITY` flag was retired on 2026-10-11); the local `ChatServer` and its `/ws/chat` upgrade
path are deleted. Without Live's service credentials (development, tests) chat is inert.

- nginx sends `/ws/chat`, `/api/chat/`, `/api/dm/`, `/api/tts/` and `/api/sounds` to Chat; Live mounts
  none of them, and a `/ws/chat` upgrade that still lands on Live is destroyed.
- Live's chat producers (AI viewer lines, relayed and RobotStreamer chat, donations and alert sounds,
  cards, `/api/mod` deletes and moderation, cache hints) go through one seam,
  [server/chat/chat-delivery.js](../server/chat/chat-delivery.js), to Chat's typed service-token ingress
  ([server/chat/chat-client.js](../server/chat/chat-client.js): `POST /internal/chat/messages|events|moderation|invalidate`,
  `GET /internal/chat/presence`). Chat persists, broadcasts and speaks (`tts`) in one call per
  operation; each carries one idempotency key reused on every retry. A Chat 4xx is logged and dropped; a 5xx
  or timeout is retried past Chat's five-minute delivery lease, then logged and dropped; neither is thrown.
- `server/chat/chat-delivery.js` also carries the surface Live's remaining modules used on the old
  chat server: the push names (`broadcastToStream`, `broadcastToChannelRoom`, …) go to the
  same ingress; synchronous reads (`getTotalConnections`, viewer counts, slow modes, a connected user's
  IP, anon ids) come from Chat's presence snapshot, polled every 3 s by `init()`; Live's IP-approval and
  ban writes send Chat a cache hint; a push with no ingress target (`forwardToGlobal`,
  `synthesizeAndBroadcastTTS`, …) is dropped and logged once, and TTS is never synthesised in Live. The
  arena commands (`/internal/chat-effects/arena-command`) answer the sender in the response's `replies`.
- Deploy notices reach Chat only as the `live.release.deployed` event: with Events publishing off the commits
  stay unannounced and the next boot tries again.
- **The old ordered-calls bridge is gone** (T3 J2): no `chat-remote.js`, no `POST /internal/live/calls`, no
  placeholder ids, and nothing under `server/` reads or writes `chat_bridge_outbox`
  (`test/chat-bridge-removed.test.js`). The table is dropped by the operator migration
  `op_002_drop_chat_bridge_outbox` through `scripts/chat-bridge-outbox-drop.js`, once the release before is
  out of rollback range: `--deliver` first hands Chat (its bridge receiver, until Chat's J3) every chat write
  that release queued and Chat never acknowledged, then `--apply` takes a backup and drops the table; the drop
  refuses while any `op = 'db'` row remains.
- Chat reads Live data and asks for side effects on `/internal/chat-context/*` and
  `/internal/chat-effects/*` (`server/chat/live-context-routes.js`), with Network service tokens
  (`live.chat_context.read`, `live.chat_effects.write`,
  `server/net/service-guard.js`). Effects re-check the acting moderator/owner/admin.
- Live reads chat stats, queues and history from Chat's internal read API —
  `POST /internal/chat/stats` (`site`, `user`, `stream`, `channel-top` and `site-daily`),
  `GET /internal/chat/messages`, `/timeline`, `/first-chat`, `/sounds`, `/sounds/by-command`,
  `/moderation/pending-ip`, `/moderation/relay-users`, `/moderation/tts-override` — through
  [server/chat/chat-reads.js](../server/chat/chat-reads.js), replacing the read mirror for home stats,
  recaps, AI context, VOD chat replay and the `/api/mod` queues. A Chat outage answers a cached value,
  never a 500; outside chat mode (dev, drills) the same reads answer null/empty — Live keeps no copy of
  Chat's tables (below).
- **The read mirror is retired** (2026-10-05): OpenVibe.Chat #25 removed the sender (its `LIVE_MIRROR`
  writer and the capture triggers), and this change removed Live's receiver — the
  `POST /internal/chat-effects/mirror` route in `live-context-routes.js`, its
  `live.chat_mirror.write` capability and the `chat-delivery.js` mirror helper. Nothing in chat mode
  read it any more: the two HOME_SERIES charts `messages` and `active` read Chat's site-daily series,
  the AI context's "first time chatting here" flag reads Chat's first-chat read, and the
  RobotStreamer `!sound` lookup reads Chat's sounds-by-command read — each through
  [server/chat/chat-reads.js](../server/chat/chat-reads.js); an unreachable Chat answers a cached value,
  else null/empty, never a Live copy.
- **Every chat table is Chat's** (roadmap T3). The staged set — `channel_moderators`,
  `channel_moderation_settings`, `emotes`, `user_tags`, `chat_ai_summaries` and `chat_timeline_events` —
  is read only through [server/chat/moderation-client.js](../server/chat/moderation-client.js) (Chat's
  internal read API, `GET /internal/moderation/...`, capability `chat.moderation.read`, cached 30 s, off
  under `LIVE_DRILL`); the dashboard, channel page and upload UI call Chat directly
  (`/api/chat/channels/:id/…`, `/api/emotes`, `/api/chat/ai/…`); alert sounds are Chat's, played on
  Live's request as an `alert` event `{ streamerId, streamId, kind }` on Chat's ingress
  ([server/monetization/alerts.js](../server/monetization/alerts.js)). Live's staged-table machinery, its
  chat-AI summary job and the old emote/channel-moderation routes were deleted in N+1; the seven
  supporting tables were dropped in N+2 and the unread `emotes` copy in N+3 (ADR-016).
- **The twelve chat tables are dropped** (T3 final step, 2026-10-05): `chat_messages`,
  `dm_conversations`, `dm_participants`, `dm_messages`, `dm_blocks`, `tts_voice_overrides`,
  `channel_sounds`, `relay_users`, `hidden_relay_users`, `pending_ip_messages`, `stream_first_chats`
  and `moderation_actions`. Chat imported them with ids kept at the cutover and has been their only
  writer since; Live's readers and writers are gone (#28–#32 and the release that carries this, #33)
  and it no longer creates them. #33 is in production and its N-1 fixtures no longer run SQL over the
  tables ([test/n-1.test.js](../test/n-1.test.js)), so SQLite-era boot migration 007 dropped them
  (ADR-028); on PostgreSQL (since 2026-10-08) they were never created. The deployment notice is Chat's too: Live
  queues `live.release.deployed` and Chat folds and stores the rolling card. `test/chat-tables-dropped.test.js`
  guards that nothing under `server/` names them.

## Features

### Real-time Chat
- Per-stream chat rooms with global fallback
- Authenticated and anonymous users (anon IDs like `anon123`)
- Message history on connect
- User presence tracking (join/leave/count)

### Moderation Tools
- **Automod** (on for every channel): racist and hateful messages are held back. The streamer and their moderators see them in red in
  their chat, with Show and Delete; the switch is in Dashboard → Moderation. Decided and enforced by OpenVibe.Chat (its `docs/automod.md`).
- Ban, timeout, unban users
- Message deletion (individual or bulk time-range purge): the lines leave every surface that showed
  them (the stream, the rest of the channel room and its popouts, the global feed) and cursor reads
  name them in `deleted_ids`. `/clear` only clears screens; the lines stay in history
- Slow mode: the channel's saved `slow_mode_seconds` (dashboard, or `/slow N` / `/slow off`), enforced
  by OpenVibe.Chat and kept across restarts; moderators are exempt
- Sub-only mode (`sub_only`: dashboard, or `/subonly` / `/subonly off` by the streamer, channel mods
  and chat staff): only people with an active channel subscription (`subscriptions`, asked through
  `GET /internal/chat-context/subscriber`), the streamer, channel mods and chat staff may chat; Network
  VIP does not count, anonymous viewers cannot chat, and when Live cannot be asked the answer is no
- Blocks: someone who blocked a person on OpenVibe.Network no longer gets that person's lines, live or
  in history reads (only their own view; moderation logs show everything)
- Word filtering and opsec filtering

### Chat Logs & Admin
- Paginated, filterable chat log viewer
- Filter by username, stream ID, date range, message type
- Export to CSV or JSON (up to 50,000 messages)
- Bulk purge by time range with preview count

### Settings Sync
- Chat settings (font size, timestamps, badges, TTS preferences) sync to server
- Server is the source of truth with local cache fallback
- Settings persist across devices via `GET/PUT /api/auth/preferences`

### What people wear
A chat line shows what its sender wears from [OpenVibe.Inventory](https://inventory.openvibe.network). Live is the
issuer of the `live.*` kinds; the Workshop's community badges are `network.badge`.
- **Name effects** (`nameFX`): a CSS class on the name, such as Rainbow or Glitch (`public/css/cosmetics.css`).
- **Particles** (`particleFX`): a burst around the name.
- **Hats** (`hatFX`): an emoji before the name.
- **Community badges** (`badgeFX`): the badge's reviewed image, from OpenVibe.Media, before the name.
- **Voices** (`voiceFX`): the TTS voice preset.

OpenVibe.Chat asks Live for these through `POST /internal/chat-context/decor`. Live reads Inventory 100 people at a
time and keeps each answer 30 seconds (`server/monetization/inventory-client.js`), and an Inventory outage just leaves
names plain. People earn items through OpenVibe.Quest's quest rewards, or are given community badges by their makers
in the Workshop. Nothing is bought or sold. The same items show on openvibe.chat, Community and Network profiles, drawn
by `openvibe-shared` `items.js`.

### Text-to-Speech (TTS)
- Site-wide server-generated TTS audio
- Self-hosted browser-voice TTS
- Per-channel TTS settings (volume, pitch, rate, voice, duration limit)
- TTS only activates on the broadcaster's own channel page

## Admin Endpoints

### Chat Logs
```
GET /api/chat/admin/logs?page=1&limit=50&username=bob&from=2024-01-01&to=2024-12-31
```

### Export Logs
```
GET /api/chat/admin/logs/export?format=csv
GET /api/chat/admin/logs/export?format=json
```

### Purge Preview
```
POST /api/chat/admin/purge/preview
Body: { "streamId": 123, "from": "2024-01-01T00:00:00Z", "to": "2024-01-02T00:00:00Z" }
```

### Execute Purge
```
DELETE /api/chat/admin/purge
Body: { "streamId": 123, "from": "2024-01-01T00:00:00Z", "to": "2024-01-02T00:00:00Z" }
```

`from` and `to` (also on the log filter and `/api/chat/:streamId/replay`) are UTC, as ISO instants
or SQLite's `YYYY-MM-DD HH:MM:SS`; both bounds are inclusive. The preview, the purge, the log filter
and VOD chat replay all read them the same way, so a purged range disappears from replay exactly.

## WebSocket Protocol

### Connect
```
wss://openvibe.live/ws/chat?stream=123
Authorization: Bearer JWT_OR_API_TOKEN        (non-browser clients)
```
Browsers send the token in the first `join` message instead (`{ "type": "join", "streamId": 123, "token": "…" }`): the socket is anonymous until then. Neither a cookie nor a `?token=` query parameter signs a socket in (both removed 2026-10-10, OpenVibe.Chat#55).

### Message Types (Client → Server)
| Type | Fields | Description |
|------|--------|-------------|
| `chat` | `message` | Send a chat message |
| `join` | `streamId` | Join a stream's chat room |

### Message Types (Server → Client)
| Type | Fields | Description |
|------|--------|-------------|
| `chat` | `username`, `message`, `timestamp`, ... | Chat message |
| `system` | `message` | System notification |
| `delete` | `messageId` | Single message deleted |
| `purge` | `fromTime`, `toTime` | Bulk messages purged |
| `tts` | `text`, `voice` | Server-generated TTS event |
| `tts-audio` | `url` | TTS audio file URL |
| `user_count` | `count` | User presence update |

### TTS playback hardening (2026-08-31)

`media-src` now includes `data:` (the mod voice preview plays a `data:audio/…` URL; without it the element dies with "no supported source"). The admin **Test Voice** (`POST /api/tts/admin/test`) and mod preview (`POST /api/mod/tts-voice/preview`) additionally return a same-origin `url` — the clip is parked in the shared TTS cache (`data/tts-cache`) and streamed from `GET /api/tts/audio/<hash>.<wav|mp3>` (strict filename, no traversal) — so playback works even where a browser or shield refuses `blob:`/`data:` audio. Chat/broadcast TTS players retry once with a `data:` URL when the element rejects the blob URL. Note: `tts-audio` WS payloads carry base64 (`audio` + `mimeType`), not a `url`.


## Auto-translation (non-English streamers)

Every channel has a **language** it lives in: the streamer's explicit `channels.chat_language`
(`PUT /api/streams/channel` with `chat_language: 'ja'` / `'auto'` …), or, when `auto`, the
language detected from any non-English line in their bio or name (`server/i18n/translate.js`).
`GET /api/streams/channel/:username` returns it as `language: { code, name, flag, explicit, translate }`,
and the chat `auth` frame carries `channel_language` so the composer can show the
"Auto-translated ↔ Japanese" pill.

When AI is enabled (`ai_enabled`, and `AI_SERVICE` not `off`; the `chat_translate_enabled` site setting defaults to on),
each chat line is translated a beat after it is broadcast and delivered to the same rooms as

```json
{ "type": "chat_translation", "id": 123, "from": "ja", "to": "en", "text": "…" }
```

Direction rules: any non-English message → English; an English message in a non-English
channel → the channel's language (so a Japanese streamer reads his chat without anyone typing
Japanese). Emote-only / command / link-only lines are skipped. Translations are cached by
content hash in the `translations` table and persisted by Chat into the message's
`metadata.translation`, so history renders them too. Calls go through `ai/llm.js` (metered, budgeted, max 3 in flight;
overflow lines simply stay untranslated).

**Any line, your language.** Every chat message also has a hover 🌐 button that asks `POST /api/i18n/translate { text, to }` for the line in the viewer's browser language (rate-limited per IP: 15/min anonymous, 40/min signed in; cached like the automatic translations). This is the third direction — a Korean viewer reading a Japanese streamer, a Japanese viewer on an English stream — so nobody is left out, English users included.

Related surfaces: `GET /api/streams/channel/:username/bio-en` (bio in English),
`GET /api/chat-ai/live-captions/:username` (English rendering of live speech — needs the AI
timeline on and a multilingual whisper model, see `WHISPER_MODEL_MULTI`; poll with `?after=<last id>`), and the home-page
"Star of OpenVibe" spotlight (`GET /api/home/star`, `star_streamer` setting / `STAR_STREAMER` env).

**Live captions in the viewer's language.** `GET /api/chat-ai/live-captions/:username?to=<lang>` adds
`text_to` to each line in any language from the response's `languages` list (an unknown code, `auto` or a
repeated `to` is a 400). A line already in that language reuses its words, `to=en` reuses the stored English,
and the rest go through the same cached batch as chat auto-translate (`translateMany`, context `speech`), so a
line is translated once for every viewer. A poll waits for the model up to `LIVE_CAPTION_DEADLINE_MS` (default
4 s, under the panel's 6 s poll), then answers with `text_to: null` (never invented text; show the original). The
model call goes on and fills the cache, and the next poll's `revised: [{ id, text_to }]` carries those late lines
(the last 10 at or before `after`, read from the cache only): replace the line with that id. A batch whose answer
has the wrong number of lines stays untranslated here instead of one model call per line, and a batch that
produced nothing pauses model calls for that language for 5 s. Without `to`, the response is as before.


## Friendly global chat (2026-09-17)

A viewer-side setting (chat settings → Behavior). When on, messages in global chat that match
`FRIENDLY_FILTER_CATEGORIES` in `server/chat/moderation-utils.js` (slurs, hate slogans, threats,
sexual content, anything sexualising minors) fold into a "N messages hidden by Friendly chat ·
Show" line. Nothing is deleted and nobody is moderated for it. It is on for a viewer's first day
(the chat `auth` message carries `newcomer`, from the account age or the anon's first sighting)
unless the viewer chose otherwise; the rules come from `GET /api/chat/filters/friendly`.

## History and rendering

`buildChatMessageEl()` in `public/js/chat.js` renders every surface (page, popout, broadcast desk,
floating widget). History renders off-screen: the newest 50 rows are swapped in at once, then the older
scrollback (up to 500 channel + 500 global rows) is put above them 10 rows at a time, as many pieces as fit
in each idle moment (`_historyPieces`), keeping the reader where they are. All of it in one task was a
2.7 s freeze on a phone-speed CPU (2026-10-17). The last 200 rows of a room are cached in localStorage per
user for an instant paint on reload (its newest 50 render). The view follows new messages unless the
reader scrolled back (`_watchChatPin`).

## Live's activity in chat: going live and saved broadcasts (2026-11-19)

Live posts its own activity as system rows that `public/js/chat.js` draws as one-line event cards (`_chatEventOf`:
the streamer's picture, who and what, the time, and Watch). Chat keeps each row's `key`, so a repeat posts nothing.

| Row | Channel's chat | Global chat |
|---|---|---|
| Going live (`server/streaming/live-events.js` `postLiveLink`): `🔴 <name> is live. Share the stream: …/@name`, metadata `live_link` | At once, not on a reconnect within the hour | A minute later if the stream is still live (`server/streaming/live-global.js`): never an 18+ stream (its flag or the channel's forced one), a banned account's or an agent stream's; a channel at most once in 30 minutes, ten an hour in all |
| A saved broadcast (`server/media-proxy/vod-notify.js`, on Media's vod.ready): `📼 <name> saved a broadcast: "<title>" (1h 02m) at …/vod/<id>`, metadata `vod_link` | Public recordings of two minutes or more | The same, never 18+; a channel at most once in 30 minutes, six an hour in all |

The same person going live again within 15 minutes updates their card instead of adding another.

A go-live card names its stream (the `first-<stream id>.jpg` picture, else the row's `stream_id`) and the page asks
`GET /api/streams/states?ids=…` (24 at most, one read for every card on the page, history included) whether that
broadcast is still on: the stream itself or a newer part of the same broadcast. Over, the card loses Watch, says
"stream ended" and offers Replay to the public recording on OpenVibe.Video when there is one. Until the answer is settled (30 minutes
after the end with a recording, three hours without) it is asked again every two minutes; a failed read, or one with
no answer in six seconds, leaves Watch and is asked again.
The streamer's name has its own line, so a narrow column cuts the picture, never the name.

## The overlay alert feed (2026-10-31)

The moments a streamer wants on their OBS overlay — "X followed", "X tipped 5 Vibes: message",
"X subscribed", "X raided with 12 viewers", "Goal reached" — arrive as one typed frame in the
channel's own chat room, so an OBS browser source on `openvibe.live` can show them as they
happen. The page itself is the streamer's own; Live sends the feed.

One frame per moment, on Chat's typed ingress (`server/overlay/overlay-alerts.js`):

```
{ type: 'overlay-alert', kind, id, at, who: { name, avatar }|null, amount: { value, unit }|null, text }
```

- `kind` — `follow`, `tip`, `sub`, `raid`, `goal`.
- `id` — unique per moment, for de-duplication on the overlay. It is a hash of the moment's own
  key (a Billing transaction, a follow revision): the same moment twice is the same id, and the id
  says nothing about who or how much.
- `at` — when it happened (ISO 8601).
- `who` — the public person: a name and an avatar, or `null` (an anonymous tip).
- `amount` — what it was worth: a number and its unit (`vibes`, `usd`, `viewers`), or `null`.
- `text` — the tipper's own words, plain text, at most 200 characters, or `null`.

Live announces a moment where it already happens: a follow (`server/social/network-follows.js`),
a tip (the on-site donation route, an OpenVibe.Tips delivery, a PowerChat tip), a subscription
(Billing's settled transaction), and a goal reached (`server/monetization/goal-announce.js`).
Live has no raid feature yet, so `raid` is only ever a test sample.

Nothing private is in the frame: no email, no account id, no Network subject, no Billing or
Network internals. The tipper's words pass Chat's own moderation the way a chat line does (the
blocked-word filter censors them, the channel's own filters drop them) — Chat does that when it
delivers the frame.

`POST /api/overlay/test-alert { kind }` fires a sample of that kind into the streamer's own room,
so they can line up OBS before the real thing happens. It is the streamer's own session only
(the route takes no target), it is rate-limited (ten a minute), and it moves no money and credits
no goal.
