# System Architecture

## Overview

OpenVibe.Live is a self-hosted live streaming platform, one of the OpenVibe services:

- **Express.js** (CommonJS) — HTTP API, HTML documents, static assets
- **PostgreSQL** (`openvibe-sdk/db`, through PgBouncer; PGlite in development and tests) — users, channels, streams, tokens, AI state, request analytics (`ov_live`, since 2026-10-08)
- **WebSocket** (`ws`) — broadcast signaling (chat and calls are OpenVibe.Chat's; robots are OpenVibe.Bot's)
- **mediasoup** — WebRTC SFU; **werift** — WHIP ingest; **Node-Media-Server** — RTMP ingest
- **FFmpeg** — recording hand-off, restreams, thumbnails, audio capture for transcription
- **OpenVibe.Network** — SSO/OAuth2 (RS256 JWTs), OpenCoins wallet, shared browser modules (`openvibe-shared`, a pinned OpenVibe.Shared release served at `/shared/*` from `node_modules`)
- **OpenVibe.Media** — VODs, clips, pastes, thumbnails and files. Live proxies to it
  (`server/media-client.js`, `server/media-proxy/`). The old local `vods`/`clips`/`pastes` tables were left out of Live's
  PostgreSQL database at the 2026-10-08 move, and no code may name them
  ([vods-and-clips.md](vods-and-clips.md#live-reads-nothing-from-the-frozen-tables)).
- **OpenVibe.Community** — pastes (`server/pastes-client.js`) and VOD/clip comments: `/api/comments` is an adapter over Community comment threads
  (`server/comments-client.js`, [vods-and-clips.md](vods-and-clips.md#comments-are-openvibecommunity-threads)); the old local `comments` table is not in Live's PostgreSQL database.

## Authentication

- Network-issued RS256 JWTs, verified with the Network public key (`server/auth/auth.js`).
- API tokens (`hbt_…`) stored as SHA-256 hashes; **scopes are enforced** — reads need any scope,
  writes need the area's scope, and money/staff/credential routes refuse tokens.
- WebSockets start anonymous or authenticated; `join` can upgrade an anonymous connection, and a
  change of identity rebuilds the socket (`openvibe-auth-changed` in `public/js/chat.js`).
- The OpenVibe account is the identity. `network.user.updated` at `POST /internal/network-events`
  keeps `subject_projection` and the linked account's username, display name, picture, colour and
  role (`server/auth/subject-projection.js`; `linked_accounts` maps a Live user to its subject).
  `users.role` is that projection's output (Network's staff roles, plus Live's own `streamer`) and is
  read locally. The key-only `POST /internal/user-role` push is gone.
- Live keeps no emails or passwords: nothing writes or reads `users.email` or `users.password_hash`
  (`test/identity-columns.test.js`). The contract step cleared the legacy values before the switch to
  PostgreSQL: no row holds an email, and `password_hash` holds only the SSO and anonymous markers (checked
  on `ov_live` on 2026-10-08); its SQLite script went with the SQLite code. The columns themselves stay.

## Frontend loading

The SPA is plain JavaScript with no build step. What loads is decided per route:

```
public/index.html        shell: navbar, empty <section id="page-*"> shells, core scripts (no page markup)
public/features.json     registry: feature → fragment, stylesheets (deferCss: linked without blocking), scripts, dependencies, stubs, idle prefetch
                         routes: URL pattern → features
public/fragments/*.html  page markup for home, channel, dashboard, broadcast, chat, documentation, content, moments, search,
                         rundown, updates (VOD and clip pages are OpenVibe.Video's)
public/css/features/*.css rules used only by one feature (split out of style.css / broadcast.css / i18n-star.css)
public/js/ov-loader.js   configures /shared/web-runtime.js (openvibe-shared): ov.load(feature), ov.route(path), ov.prefetch(),
                         route generations, scopes, stubs, transactional asset groups, ov.diagnostics()/ov.leaks()
public/js/app.js         core: router, auth, API helper, shared renderers, connection pill
public/js/app-*.js       route code split out of app.js: home, channel, media, chatpage, docs
public/js/chat-core.js   the part of chat every page needs: toast(), the chat settings, the floating chat
                         button's visibility, the ?vcInvite= deep link. The chat UI itself (public/js/chat.js)
                         belongs to the pages that have chat.
```

- **First paint.** `server/web/assets.js` renders `index.html` for the requested path: the route's
  stylesheets go in `<head>` (right after `style.css`), its scripts after the core scripts, and its
  fragment is inlined into the section shell. A direct visit needs no extra round trip, and a page
  carries only its own markup: the home page's hero and lists are inlined on `/` alone, so every
  other page has one `<h1>`, its own (`test/shell-one-h1.test.js`).
- **Navigation.** `routeFromURL()` calls `whenRouteReady(page, render)`: the loader inserts the
  feature's markup first (modules bind to it on load), then dependencies, stylesheets and scripts in
  order, runs the feature's `after` hook once, and renders only if the route generation is still
  current (a slow bundle can no longer start the broadcast desk on the page you moved to).
- **Unknown pages.** Every page path gets the same shell, but a path that names nothing answers
  **404** (server/web/page-status.js, the SPA fallback): an unknown route, a channel whose user does
  not exist, a VOD or clip Media does not have or that this visitor may not see (private items, by
  the rule in server/media-proxy/access.js), an unknown paste, recap or stream. The client renders
  its not-found view (`showNotFound()`) at the same URL. The server's page list mirrors
  `routeFromURL()`: add a new top-level route to both (test/page-status.test.js compares them).
  Media and paste lookups are cached per id for a minute and wait at most 2.5 s; when Media or
  Community cannot answer, the page is 200, never a false 404.
- **Stubs.** Inline handlers such as `onclick="openSetupHub()"` work before a feature is loaded: the
  stub loads the feature, then calls the real function.
- **The chat is a lazy feature.** The chat UI (`public/js/chat.js` — the socket, the messages, the
  panels, the moderation — with `public/js/chat-shared.js` and `public/css/chat-shared.css`) is 340 KB
  of JavaScript, so only the pages that have chat ask for it: the routes `/@…`, `/stream/…`, `/chat`
  and `/broadcast` name the feature `chatUI` (public/features.json). It is a route feature and not a
  dependency of `channel`, so the home page's idle prefetch of the channel page does not carry it.
  The part of chat that every page needs — `toast()`, the chat settings, the floating chat button's
  visibility, the `?vcInvite=` deep link — is `public/js/chat-core.js`. The chat UI's inline handlers
  (the floating button, the chat pane's buttons) are in the feature's `stubs`, so a click before it
  has loaded fetches it and then does the thing (`test/chat-ui-lazy.test.js`).
- **Prefetch.** Hover or keyboard focus on an in-site link prefetches that route's files
  (`<link rel=prefetch>`, download only); a route's `idle` list is prefetched after load. Skipped on
  Save-Data, 2G and low-memory devices.
- **Lifecycle.** `teardownRoute()` starts a new generation and disposes `ov.scope()` (timers,
  listeners, observers, AbortSignal), and stops the players, sockets and polls each page owns.
  `test/browser/smoke.js` navigates a nine-route lap three times and fails if timers, sockets,
  window/document listeners or DOM nodes keep growing.
- **Page events.** `showPage()` dispatches `ov:page`; the loader dispatches `ov:fragment` when markup
  arrives. Modules listen to these instead of observing every section.
- **Assets.** Every asset URL is content-hashed at serve time (see [deploy.md](deploy.md#assets-and-caching)).
- **Cached-first rendering.** `apiSWR()` (public/js/app-home.js) paints the home page's public data
  from `localStorage` (versioned records, keyed by user id) and reconciles with the fresh response.
- **Featured live stream.** `public/js/home-featured.js` (feature `featured`) loads only when someone is
  live: `GET /api/home/featured` picks and rotates the stream; playback is FLV (RTMP) or the JSMPEG relay,
  live frames for WebRTC. Off switch remembered in `localStorage` (`ov_home_featured_off`).
- **Content and Moments.** `/content` is what people made (VODs, clips people cut, people's pastes);
  `/moments` is what the AI made (auto-clips, AI moment pastes, AI-written after-show recaps), every
  card marked AI. `/vods`, `/clips` and `/pastes` are `/content` with that filter (the address becomes
  `/content?type=…`). One lazy feature (`public/js/content-feed.js`, fragments `content`/`moments`):
  a masonry of cards (one column on phones, two or three wider), infinite scroll by cursor, clips
  that play muted one at a time when mostly in view. The server merges the sources
  (`server/content/feed.js`, `GET /api/content/feed` and `/api/content/moments`): who made an item is
  the store's answer, never a guess here (Media's clip `auto_generated`, Community's paste `origin`,
  `stream_recaps.ai`), each source filters server-side, public items only. The cursor carries each
  source's offset (and a Top window's start); source pages are cached 30 s (Top 2 min) and a page
  waits at most 4 s for Media and Community, leaving a slow one out and asking again on the next
  page. Auto-clips made before Media kept the flag are marked from Live's `auto_clip_log`
  (`syncAutoClipFlags` in `server/ai/auto-clip-job.js`).
- **Voice channels.** `public/js/call.js` + `voice-channels.js` (feature `voice`, chat route): full-mesh
  WebRTC, signalling over `/ws/call`. Calls are OpenVibe.Chat's (its `server/calls/`): nginx sends `/ws/call`,
  `/api/streams/voice-channels…` and `/api/streams/:id/call` to Chat (the include in `deploy/nginx/openvibe.live.conf`),
  and Live's own call server was deleted on 2026-10-10. The newcomer offers, existing members answer; Chat pushes the
  channel list to every chat socket (`voice-channels` message); TURN credentials come from `server/net/turn.js`
  (short-lived with `TURN_AUTH_SECRET`). Live tells Chat about a stream's call through
  `server/streaming/calls-authority.js`: go-live, stream end, WHIP teardown and the admin force-end create or remove the
  stream's voice channel (POST/DELETE `/internal/calls/stream-channel`; OpenVibe.Chat `docs/calls-cutover.md`).
- **Budgets.** `scripts/perf/check-budgets.js` (in `npm test`) fails if the home page's HTML, eager
  JavaScript or blocking CSS grow past recorded limits, or if route code returns to the home page.

## Streaming Protocols

### WebRTC (browser broadcast)
```
Browser → mediasoup Router → Consumers → Viewers     (viewer sockets only for live streams)
```

### WHIP
```
OBS / browser → POST /whip/:slot (slot key) → werift → mediasoup → Viewers
```
With `LIVE_MEDIA_PLANE` on, mediasoup runs in its own process and Live drives it over a unix socket, so WHIP ingest and
WHEP viewers go on while Live restarts: see [media-plane.md](media-plane.md).

### RTMP
```
OBS → Node-Media-Server :1935 → HTTP-FLV (127.0.0.1 only) → Viewers via /api/streams/rtmp-proxy
```

### JSMPEG
```
FFmpeg → WebSocket relay → Canvas viewers
```

Recording, VODs and clips are produced by OpenVibe.Media from the live session
(`server/streaming/recorder.js` starts and stops Media recordings).

## Chat
```
Client WS → OpenVibe.Chat (127.0.0.1:4400; nginx routes /ws/chat, /api/chat/, /api/dm/, /api/tts/, /api/sounds there)
```
Live runs no chat WebSocket server or chat REST routes: it delivers to Chat's typed ingress through
`server/chat/chat-delivery.js` (producer pushes, moderation, cache hints) and reads Chat's snapshot for
presence. The room is derived from the stream the client joined; offline channel chat applies the
channel's bans and chat rules. Reconnects are jittered; Chat's `server_restart` notice makes the next reconnect quick and,
if the socket then drops, shows "OpenVibe is updating" until it is back (history refills on reconnect). Live sends
no such notice: its restarts do not touch chat sockets. See [chat-system.md](chat-system.md).

## Server runtime

| Module | Path | Purpose |
|--------|------|---------|
| Entry | `server/index.js` | Express, security headers + report-only CSP, static mounts, WS upgrade, boot, shutdown |
| Assets | `server/web/assets.js` | content hashes, HTML rewriting, route assets, fragments, previous-release serving |
| Serializers | `server/web/serializers.js` | public shapes for streams, slots, channels, profiles (secrets off by default) |
| Egress | `server/net/egress.js` | fetching user-chosen URLs: address policy, redirects, loopback proxy for yt-dlp/ffmpeg |
| Jobs | `server/utils/jobs.js` | single-flight, jittered background loops; stopped on shutdown; stats for diagnostics |
| Limits | `server/utils/limit.js` | semaphores for CPU-heavy work (offline encodes, stream-memory captures) |
| Diagnostics | `server/diagnostics.js` | event-loop delay, memory, sockets, jobs, queues, migrations → `GET /api/admin/diagnostics` |
| Log redaction | `server/utils/redact.js` | stream keys and credentials in log lines |
| Database | `server/db/database.js` | every query, async (`openvibe-sdk/db`) |
| Migrations | `migrations/NNNN_*.sql` | the schema, applied at boot by the owner role (`openvibe-sdk/db` migrate: ledger, advisory lock, expand/migrate/contract phases) |
| Chat delivery | `server/chat/chat-delivery.js` | Live's one seam to OpenVibe.Chat (pushes, moderation, cache hints, presence) |
| Streams | `server/streaming/routes.js` | stream and slot CRUD, channel pages |
| Media proxy | `server/media-proxy/*.js` | VODs, clips, pastes, thumbnails via OpenVibe.Media |
| Auth | `server/auth/auth.js`, `server/auth/permissions.js` | JWT/API tokens, scopes, role ranks |
| Analytics | `server/analytics/store.js` | request analytics in the `analytics_*` tables within ADR-021 (see [Analytics](#analytics-adr-021)) |

### Migrations

The schema is `migrations/NNNN_*.sql`, applied at boot on the owner's direct connection (`DATABASE_DIRECT_URL`) before
the service serves on the pooled runtime role (`DATABASE_URL`, PgBouncer in transaction mode). Each file names its
phase (`expand`, `migrate`, `contract`); a contract migration names the expand it completes and waits out the N-1
window. A file that has run is never edited: the next change is a new file. `0002_live.sql` was generated from
production's SQLite schema at the switch to PostgreSQL (2026-10-08) and carries the compatibility functions the queries
use (`datetime()`, `julianday()`, `ov_now()`).

### Analytics (ADR-021)

`openvibe-shared/analytics` (the one ADR-021 module for Live, Tools and Network, wired in `server/index.js`)
records one row per finished request in the `analytics_*` tables of Live's PostgreSQL database
and rolls rows up hourly and daily for the Network admin dashboards. What a raw row may carry is bound by
ADR-021 (OpenVibe.Contracts `docs/adr/ADR-021-analytics.md`):

- **Stored:** event type, service, **route template** (the matched Express route, else `privacy.normalisePath`:
  no query string, ids/hashes/ULIDs → `:id`, the segment after words like `vod`, `p`, `u`, `users` → `:param`,
  `/@name` → `/@:user`), method, status, response time, a **rotating session id**, country (CDN header),
  **user-agent class** (`chrome/windows/desktop`, `bot:googlebot`) plus browser/os/device, referer
  **origin** only, bot flags, a signed-in flag, timestamp.
- **Never stored:** IP address, user or subject id, city/precise location, the user-agent string, full
  referer URLs. The `ip`, `user_id`, `city` columns remain for compatibility and are always NULL.
- **Session id:** 16 random hex chars kept in memory against the visitor hash; new after 30 minutes idle
  and at every UTC midnight. Not derived from any id.
- **Bot rate check:** per-IP hit counters for the current and previous minute, in memory only (dropped
  after 2 idle minutes). `analytics_rate_tracking` is emptied at boot and no longer written.
- **Unique visitors:** `HMAC-SHA256(day salt, ip + "\n" + user agent)`, truncated to 16 hex chars. The salt is
  random per UTC day (`analytics_day_salts`; deleted once the day is over). Hashes live only in
  `analytics_visitor_days`, never in raw events, and are deleted by the first hourly aggregation after
  their day ends — right after that day's final rollup — so none outlives its day by more than about an
  hour. Rollups keep counts only, and a recompute never lowers a stored unique count. Raw-event
  dashboards (sub-48 h summaries, realtime, top pages) count distinct sessions instead of IPs; "new vs
  returning visitors" and daily `new_users` are no longer measured (NULL).
- **Retention:** raw events older than 30 days are deleted nightly in batches (job `analytics-prune`,
  `pruneRawEventsPg` in `server/analytics/store.js`); rollups are kept.
- **Opt-out:** a request with `Sec-GPC: 1` or `DNT: 1` is not recorded at all: no raw row, visitor hash,
  session id or rate counter, so it is also missing from the rollups.

## OpenVibe Integration

SSO and wallet come from OpenVibe.Network; media storage and processing from OpenVibe.Media. Binding
inter-service contracts are in `../CONTRACTS.md` (OpenVibers workspace). Deployment:
[deploy.md](deploy.md). Security posture: [../SECURITY_AUDIT.md](../SECURITY_AUDIT.md). Measurements:
[performance-audit.md](performance-audit.md).

### Durable events (OpenVibe.Events)

Live publishes through one transactional outbox (`event_outbox`, [server/events/stream-events.js](../server/events/stream-events.js);
off unless `EVENTS_URL` and `OV_OAUTH_CLIENT_SECRET` are set). Every event is queued in the same PostgreSQL
transaction as the change it describes.

| event | when | subject |
|---|---|---|
| `live.stream.started` / `live.stream.ended` | a `streams` row goes live / ends | `stream <id>` |
| `live.release.deployed` | the first boot that runs new commits ([server/events/release-events.js](../server/events/release-events.js)), queued with the `deploy_last_announced` update; payload: `service`, `release`, `commit`, `previous`, `commit_count`, `commits[]` (≤ 40), `deployed_at`, `notes_url` | `release <head sha>` |
| `live.setup.task_completed` | a go-live setup hub task reads as done for the first time ([server/streaming/setup-progress.js](../server/streaming/setup-progress.js)), queued with its `live_setup_tasks` row; payload: `task`, `user`, `title`, `group`, `completed_at`, `done`, `total`. OpenVibe.Quest turns each task into a quest | `user <usr_…>` |

The chat deploy notice is Chat's: Live queues `live.release.deployed` and OpenVibe.Chat folds and
stores the rolling card (C-84). Live keeps no chat table of its own. The event is the raw release: every new
commit as Git has it, except a pin bot's library bump (a release of only bumps emits no event and is only recorded
as announced). Other services read it whole. What a room sees is decided where the card is drawn: `public/js/chat.js`
applies the shared rule in `public/js/deploy-news.js` to the stored subjects (workshop titles, pins, reverts, docs,
tests) on the card, the floating widget, the cross feed and live system rows (`_deployVisible`, `_deployRowForSurface`),
and asks Live `GET /api/updates/held?c=<short hashes>` ([server/chat/deploy-summary.js](../server/chat/deploy-summary.js))
which commits only touched `test/`, `scripts/`, `docs/`, `.github/` or lockfiles, since the v1 payload is a closed
schema (Contracts v0.511.0) with no file lists. Until that answer comes the title rule alone decides; then what is drawn
is redrawn without them. Chat's own `message` text still lists every commit, so a Chat-side filter is still wanted for
readers other than `chat.js`.

Live consumes, each on its own endpoint with its own subscription secret, signature v2 only, applied once
through the SDK inbox (`idempotency_receipts`):

| topics | endpoint | secret | subscribe with |
|---|---|---|---|
| `openre.session.*` | `/internal/openre-events` | `OPENRE_EVENTS_SECRET` | OpenRestream's `scripts/subscribe-live-events.js` |
| `media.vod.*`, `media.clip.*`, `media.storage.*` | `/internal/media-events` | `MEDIA_EVENTS_SECRET` | `scripts/subscribe-media-events.js` |
| `network.user.*`, `network.follow.*`, `network.account.*` | `/internal/network-events` | `LIVE_EVENTS_SECRET` | `scripts/subscribe-media-events.js --network` |
| `billing.transaction.settled`, `billing.entitlement.changed` | `/internal/billing-events` | `LIVE_EVENTS_SECRET` | `scripts/subscribe-media-events.js --billing` |
| `tips.interaction.ready` | `/internal/tips-events` | `LIVE_EVENTS_SECRET` | `scripts/subscribe-media-events.js --tips` |

Billing's events ([server/monetization/billing-events.js](../server/monetization/billing-events.js)): "Vibes credited"
to a buyer, "Subscribed!" for a provider-paid subscription (with the sub alert on the streamer's PowerChat overlay when
PowerChat paid), the channel's celebration for a site-routed PowerChat tip, and the subscription notices (could not
auto-renew, renewal failed, ended).

OpenVibe.Tips posts its own chat lines to OpenVibe.Chat, so a tip it settled (from openvibe.tips, or on a streamer's own
PowerChat through Billing) reaches Live only as `tips.interaction.ready` ([server/tips/tips-events.js](../server/tips/tips-events.js)):
Live reads Tips' view of it (`tips.interaction.get`: the public name, no amount when hidden), records it in `channel_tips`
and advances the channel's donation goal. Live's own donations (origin `billing`) are left alone. With
`LIVE_POWERCHAT_TIPS=1` (off by default) a tip paid on OpenVibe.Tips also goes to the creator's PowerChat overlay with
`externalId` `tips:<interaction id>`, and with no amount when the supporter hid it; a tip paid on PowerChat is not sent back.

#### Media outcomes over Events

Media reports `vod.ready|failed`, `clip.ready|failed` and `storage.alert|recovered` as `media.*` events. It
writes each event in the state change's transaction, and Events delivers it to `POST /internal/media-events`
(signature v2, `MEDIA_EVENTS_SECRET`). [server/media-proxy/outcomes.js](../server/media-proxy/outcomes.js)
applies each outcome once (receipt `media:<object type>:<object id>:<event id>`, consumer
`live-media-outcomes`), so a redelivery is a no-op. Only Live's tenant (`MEDIA_APP_ID`) counts, and
`media.object.uploaded` is ignored.

This is the only path. The direct webhook (`POST /internal/media-webhook`, `MEDIA_WEBHOOK_SECRET`) carried the
same outcomes during the transition. It was retired on 2026-10-10, after Events had delivered every one of
Live's 123 media outcomes with no dead letters: Live's `webhook_url` was cleared in Media's `apps` row and seed,
and the route, `server/media-proxy/webhook.js`, `MEDIA_WEBHOOK_SECRET` and `MEDIA_EVENTS_AUTHORITY` were
deleted.
