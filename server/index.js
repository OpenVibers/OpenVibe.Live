/**
 * ╔═══════════════════════════════════════════════════════════╗
 * ║              OpenVibe.Live — Main Server                  ║
 * ║        Open Live Streaming, Community Run · openvibe.live         ║
 * ║   Part of the OpenVibe network — Open Source & Community  ║
 * ╚═══════════════════════════════════════════════════════════╝
 *
 * Streaming: JSMPEG + WebRTC (Mediasoup) + RTMP
 * Media (VODs/clips/thumbnails): OpenVibe.Media (openvibe.media); pastes: OpenVibe.Community
 * Identity/SSO + OpenCoins wallet: OpenVibe.Network (openvibe.network)
 * Chat: WebSocket with anon handling + word filter
 * Currencies: Vibes (tips/cashout, local) + OpenCoins (network wallet)
 * Robots: OpenVibe.Bot's (a channel bound to a robot embeds its panel; chat commands drive it through Bot)
 */

// Prevent sub-service port conflicts from crashing the main HTTP server
// While stopping, a database connection that drops (PgBouncer or PostgreSQL restarting in the same
// systemd wave, as on 2026-10-22) is expected: a client checked out of the pool for a transaction has
// no 'error' listener (pg-pool removes its idle one on checkout), so pg's "Connection terminated
// unexpectedly" arrives here. Log it and let the graceful stop finish and exit 0.
let _shuttingDown = false;
const { isPgConnectionError } = require('./utils/pg-errors');
process.on('uncaughtException', (err) => {
    if (err.code === 'EADDRINUSE') {
        console.warn(`[Server] Port ${err.port || '?'} already in use — sub-service skipped`);
    } else if (_shuttingDown && isPgConnectionError(err)) {
        console.warn(`[Server] Database connection dropped during shutdown (expected): ${err.message}`);
    } else {
        console.error('[Server] Uncaught exception:', err);
        process.exit(1);
    }
});

// Node >=15 defaults to --unhandled-rejections=throw, i.e. ONE stray rejected promise
// anywhere kills the whole server. That is not a theoretical risk here: werift dispatches
// RTP to its sender through Event.execute(), which invokes an `async` subscriber WITHOUT
// awaiting or catching it (werift/lib/common/src/event.js). So every rs-passthrough-relay
// videoTrack.writeRtp() spawns a floating promise, and any DTLS/SRTP hiccup inside
// RTCRtpSender.sendRtp() surfaces here — taking down streaming, chat and the API with it,
// and skipping rsPassthroughRelay.stopAll() so RobotStreamer is left holding stale
// producers (black video, audio still playing) until its own ICE timeout reaps them.
// A rejected promise is a bug to fix, never a reason to drop every live viewer: log it
// loudly with the stack and keep serving.
process.on('unhandledRejection', (reason) => {
    const err = reason instanceof Error ? reason : new Error(`Non-error rejection: ${String(reason)}`);
    console.error('[Server] Unhandled promise rejection (kept alive):', err.stack || err.message);
});

const path = require('path');
const fs = require('fs');

// Load env before anything else
require('dotenv').config({ path: path.resolve(__dirname, '../.env') });

// Restore-drill mode (LIVE_DRILL=1, `ovhost drill live`): refuse an unsafe environment before
// anything opens a file, then cut every way out of the process but its own HTTP port. The instance
// serves reads from a restored copy of the database and starts nothing else (server/drill.js).
const drill = require('./drill');
if (drill.enabled) {
    try {
        drill.assertSafe();
    } catch (err) {
        console.error(`[Drill] ${err.message}`);
        process.exit(1);
    }
    drill.installGuards();
    console.log(`[Drill] LIVE_DRILL: restore-drill instance on ${process.env.HOST}:${process.env.PORT}, database ${process.env.DATABASE_URL ? 'the restored copy (DATABASE_URL)' : 'embedded PGlite under DATA_DIR'}, data ${path.resolve(process.env.DATA_DIR)}. Reads only; no background work, sockets or outbound connections.`);
}
const paths = require('./paths');

const express = require('express');
const http = require('http');
const helmet = require('helmet');
const cookieParser = require('cookie-parser');
// A restore drill has one loopback client and answers reads only: no limiter (and so no limiter timers).
const rateLimit = drill.enabled ? () => (req, res, next) => next() : require('express-rate-limit');
const config = require('./config');
const assets = require('./web/assets');
const { sendDocument } = require('./web/document-response');
const { applyStandaloneCsp, documentProfile } = require('./web/standalone-csp');
const cache = require('openvibe-shared/cache-policy');
// Starts the event-loop delay histogram at boot so the first diagnostics window is complete.
require('./diagnostics');

// Database
const db = require('./db/database');

// Streaming
const jsmpegRelay = require('./streaming/jsmpeg-relay');
const webrtcSFU = require('./streaming/webrtc-sfu');
const rtmpServer = require('./streaming/rtmp-server');

// Real-time
const chatDelivery = require('./chat/chat-delivery');
const broadcastServer = require('./streaming/broadcast-server');

// Routes
const authRoutes = require('./auth/routes');
const streamRoutes = require('./streaming/routes');
const monetizationRoutes = require('./monetization/routes');
const coinsRoutes = require('./monetization/coins-routes');
const cosmeticsRoutes = require('./monetization/cosmetics-routes');
const cosmeticsModule = require('./monetization/cosmetics');
// Media subsystem (VODs/clips/thumbnails) lives in OpenVibe.Media now, and pastes in
// OpenVibe.Community — these thin proxy routers preserve the public API paths the SPA calls.
const mediaClient = require('./media-client');
const vodRoutes = require('./media-proxy/vods');
const clipRoutes = require('./media-proxy/clips');
const commentRoutes = require('./media-proxy/comments');
const thumbnailRoutes = require('./media-proxy/thumbnails');
const liveThumbs = require('./media-proxy/live-thumbs');
const pasteRoutes = require('./media-proxy/pastes');
const recorder = require('./streaming/recorder');
const adminRoutes = require('./admin/routes');
const { requireAuth } = require('./auth/auth');
const permissions = require('./auth/permissions');
const robotStreamerRoutes = require('./integrations/routes');
const themeRoutes = require('./themes/routes');
const metaRoutes = require('./meta/routes');
const robotStreamerService = require('./integrations/robotstreamer-service');
const chatRelayService = require('./integrations/chat-relay-service');

// Restream
const restreamRoutes = require('./streaming/restream-routes');
const restreamManager = require('./streaming/restream-manager');
// ADR-021 analytics: no IP/user id, route templates, 30-day raw retention; Sec-GPC/DNT not recorded.

// WHIP (WebRTC-HTTP Ingestion Protocol)
const whipHandler = require('./streaming/whip-handler');

// ── Express App ──────────────────────────────────────────────
const app = express();
// Times leave with their zone (openvibe.design rule 148): the SQLite-era text columns are UTC.
app.use(require('./iso-times').isoJsonTimes);
// IndexNow (openvibe-shared/indexnow): created once at boot from INDEXNOW_KEY. Unset → off (no key
// file, nothing sent); a malformed key disables it instead of failing the boot. The notifier pings
// the channel page when a stream goes live (server/indexnow-notify.js, db.createStream).
{
    let indexnow;
    try {
        indexnow = require('openvibe-shared/indexnow').createIndexNow({ host: config.baseUrl, key: config.indexnow.key });
    } catch (err) {
        console.warn('[IndexNow] disabled:', err.message);
        indexnow = require('openvibe-shared/indexnow').createIndexNow({ host: config.baseUrl, key: '' });
    }
    require('./indexnow-notify').use(indexnow);
    if (indexnow.enabled) app.use(indexnow.keyFile);
}
// GET /openapi.json (SEO-3): this service's public API as OpenAPI 3.1, generated from the contracts
// (openvibe-contracts); the operations they mark internal-only are left out.
app.get('/openapi.json', (_req, res) => {
    const doc = require('openvibe-contracts').openapi.document('live');
    if (!doc) return res.status(404).type('text/plain').send('No API document.');
    const METHODS = new Set(['get', 'put', 'post', 'delete', 'patch', 'head', 'options']);
    const paths = {};
    for (const [p, item] of Object.entries(doc.paths || {})) {
        const kept = {};
        for (const [k, op] of Object.entries(item || {})) {
            if (!METHODS.has(k)) { kept[k] = op; continue; }
            const vis = [].concat((op && op['x-openvibe-visibility']) || []);
            if (vis.length && vis.every((v) => v === 'internal')) continue;
            kept[k] = op;
        }
        if (Object.keys(kept).some((k) => METHODS.has(k))) paths[p] = kept;
    }
    res.set('Cache-Control', 'public, max-age=3600').set('Access-Control-Allow-Origin', '*').json({ ...doc, paths });
});
const server = http.createServer(app);

// ── Graceful stop (openvibe-sdk/service) ─────────────────────
// SIGTERM/SIGINT (non-drill) run this once: stop steps, beforeDrain (sockets and child processes stop while the
// HTTP server still takes connections), a 4 s drain, then the close steps; past 5 s the process exits 1.
// signals: false: shutdown() below installs the handlers, because a drill stops its own way.
const { gracefulStop, telemetry } = require('openvibe-sdk/service');
const { createAnalyticsCollector, withAnalyticsFlush } = require('./analytics-collect');
const { createPgTelemetrySink, startTelemetryRetention } = require('openvibe-sdk/telemetry');
let telemetryRetention = null;   // request telemetry's 14-day retention, started in start() (never under LIVE_DRILL)
const SHUTDOWN_DEADLINE_MS = 5000;
let shutdownDeadline;
const stopper = gracefulStop({
    name: 'Live',
    server,
    signals: false,
    drainMs: 4000,
    deadlineMs: SHUTDOWN_DEADLINE_MS,
    deadlineExitCode: 1,
    stop: [
        () => {
            _shuttingDown = true;
            console.log('\n[Server] Shutting down...');
            // Stop admitting broadcast sockets immediately (including an upgrade already waiting on the ban check):
            // the reconnecting studio must reach the new process, not this draining one. Announce the restart now,
            // before any slow flush (the RUM save below can await the database), so a studio that drops gets the fast
            // reconnect notice and a stalled flush cannot consume the exit deadline before the notice is sent.
            try { broadcastServer.beginDrain(); } catch { /* */ }
            try { broadcastServer.announceRestart({ reconnectInMs: 500 }); } catch { /* */ }
            // Stop advertising readiness immediately: from here on this process is draining, and anything
            // gating on /api/ready should see that before the socket actually closes.
            _bootComplete = false;
        },
        // Kill any in-flight whisper/ffmpeg transcription children so they don't orphan
        // (and so their temp files get cleaned by the close handlers). The interrupted VOD
        // is left in 'processing' → re-queued to 'pending' on next boot (crash recovery).
        () => { const n = require('./ai/transcribe').killActive(); if (n) console.log(`[Server] Killed ${n} transcription child(ren)`); },
        () => { const n = require('./ai/timeline-job').stopAll(); if (n) console.log(`[Server] Stopped ${n} continuous audio capture(s)`); },
        () => { require('./ai/media-analysis').killActive(); },
        // Cleanly END RobotStreamer passthrough streams FIRST (before the exit races the reconnect).
        // This closes our protoo peers so RS's SFU closes the producers now and tells its viewers,
        // instead of leaving stale producers that black out RS video (audio still playing) on the next
        // go-live until viewers refresh. Done up-front so RS has the whole shutdown window to propagate.
        () => { const n = require('./integrations/rs-passthrough-relay').stopAll(); if (n) console.log(`[Server] Closed ${n} RobotStreamer passthrough(s)`); },
        // No new background runs from here on (the jobs helper's loops); and end SSE streams so
        // the drain can actually complete instead of always hitting the deadline.
        () => { require('./utils/jobs').stopAll(); },
        // The Events relay stops while the database is open (events queued from here on wait in the outbox).
        () => require('./events/stream-events').stop(),
        async () => { if (!drill.enabled && rumRestored) await db.setState('rum_state', JSON.stringify(rum.state())).catch(() => {}); },
        () => { require('./streaming/live-events').closeAll(); },
    ],
    beforeDrain: async () => {
        // The restart notice was sent when drain began (first stop step), before any slow database flush.
        // Small delay to let the message reach clients before closing sockets
        await new Promise((resolve) => setTimeout(resolve, 300));
        try { restreamManager.stopViewerCountPolling(); } catch { /* */ }
        try { restreamManager.stopAll(); } catch { /* */ }
        try { recorder.stopAll(); } catch { /* */ }
        try { chatDelivery.close(); } catch { /* */ }
        try { broadcastServer.close(); } catch { /* */ }
        try { jsmpegRelay.closeAll(); } catch { /* */ }
        try { webrtcSFU.closeAll(); } catch { /* */ }
        try { rtmpServer.stop(); } catch { /* */ }
    },
    close: withAnalyticsFlush(() => p1Analytics, [
        async () => { try { await analyticsStore.close(); } catch (err) { console.error('[Analytics] Shutdown:', err); } },
        async () => { if (telemetryRetention) await telemetryRetention.stop(); await telemetry.stop(); },   // request telemetry flushes while the database is open
        async () => {
            // A RobotStreamer passthrough's end, written by its stopAll() above, lands before the database closes.
            await require('./integrations/rs-signoff').settled();
            await db.close();
            console.log('[Server] Goodbye — keep the vibe alive.');
        },
    ], { shutdownDeadline: () => shutdownDeadline }),
});

// What this server runs (ADR-016): GET /release.json below, and release_info in /metrics.
// In the release layout (/opt/openvibe.live/releases/<time>-<sha8>, a root-owned git worktree) the
// service user cannot run git there, so the release id also comes from the directory's name.
// Components (server/web/release-components.js): a styles-only release is swapped into open tabs in place; the
// root is the `current` link (OV_APP_ROOT), and the manifest is rebuilt when files change (recheckMs), so a
// static-only release switch, which does not restart this process, is reported as the release it is.
const appRoot = process.env.OV_APP_ROOT || path.join(__dirname, '..');
const release = require('openvibe-shared/release').createRelease({
    service: 'live', root: appRoot, env: releaseEnv(), components: require('./web/release-components').componentsFor(appRoot), recheckMs: 30000,
});
// Static pages' sitemap lastmod is the release's commit time — never the boot time (released_at falls back to it
// when the commit time cannot be read).
{
    const r = release.full();
    if (r.released_at !== r.booted_at) require('./seo/discovery').setReleasedAt(r.released_at);
}
function releaseEnv() {
    if (process.env.RELEASE_COMMIT) return process.env;
    // The release id is the directory `current` points at (…/releases/<time>-<sha8>), read at every rebuild.
    const env = { ...process.env };
    Object.defineProperty(env, 'RELEASE_COMMIT', { enumerable: true, get() {
        let dir = appRoot;
        try { dir = require('fs').realpathSync(appRoot); } catch { /* keep */ }
        const m = /-([0-9a-f]{7,40})$/.exec(path.basename(dir));
        return m ? m[1] : undefined;
    } });
    return env;
}
// Metrics first, so every request is counted (by route template, never by raw URL). GET /metrics
// answers direct loopback callers only; through nginx it is a 404 (server/web/observability.js).
const observability = require('./web/observability');
const { registry: metricsRegistry } = observability.mountMetrics(app, { release });
app.use(telemetry.middleware);   // request telemetry (openvibe-sdk/service): a no-op until start() calls telemetry.init()
if (!drill.enabled) require('./ai/ai-media-analyze').registerMetrics(metricsRegistry);
if (!drill.enabled) require('./ai/media-analysis').registerMetrics(metricsRegistry);

function normalizeOrigin(origin) {
    if (!origin || typeof origin !== 'string') return null;
    try {
        return new URL(origin).origin;
    } catch {
        return null;
    }
}

function getAllowedOrigins() {
    const allowed = new Set();
    const baseOrigin = normalizeOrigin(config.baseUrl);
    if (baseOrigin) {
        allowed.add(baseOrigin);
        // Auto-add www variant (and vice versa) to prevent WS rejection when
        // accessing via www.openvibe.live vs openvibe.live
        try {
            const url = new URL(baseOrigin);
            if (url.hostname.startsWith('www.')) {
                allowed.add(`${url.protocol}//${url.hostname.slice(4)}${url.port ? ':' + url.port : ''}`);
            } else {
                allowed.add(`${url.protocol}//www.${url.hostname}${url.port ? ':' + url.port : ''}`);
            }
        } catch {}

        // Warn loudly when BASE_URL wasn't set and we're in production
        if (process.env.NODE_ENV === 'production' && baseOrigin.includes('localhost')) {
            console.error('[CORS] CRITICAL: config.baseUrl is localhost in production — CORS will reject all browser requests!');
            console.error('[CORS] CRITICAL: Set BASE_URL in .env or configure it via the openvibe.network admin URL registry.');
        }
    }

    // Add the SSO provider origin (openvibe.network) for OAuth callbacks and cross-domain API calls
    const openvibeToolsOrigin = normalizeOrigin(config.openvibeToolsUrl || process.env.OV_NETWORK_URL);
    if (openvibeToolsOrigin) {
        allowed.add(openvibeToolsOrigin);
    } else {
        // OpenVibe default — allows openvibe.network and admin panel to call this service
        allowed.add('https://openvibe.network');
    }

    // The account hub on its own origin (Network, since 2026-11-07): its go-live widget follows /api/live-events
    // and its Today card reads who is live, as it did on openvibe.network/my.
    allowed.add('https://openvibe.my');

    // openvibe.games game client calls cosmetics API cross-origin
    allowed.add('https://openvibe.games');

    // openvibe.tools + its satellites (pastes., dev., net., img., text., …) call this
    // API from the browser — pastes.openvibe.tools hosts the paste UI and was being
    // CORS-rejected outright, so every paste action from there failed. Subdomains are
    // matched by suffix in isAllowedOrigin() rather than enumerated, since satellites
    // are added over time; the apex is listed here for the exact-match fast path.
    allowed.add('https://openvibe.tools');

    if (config.nodeEnv !== 'production') {
        [
            'http://localhost:3000',
            'http://127.0.0.1:3000',
            'http://localhost:5173',
            'http://127.0.0.1:5173',
            'http://localhost:3200',
        ].forEach(origin => allowed.add(origin));
    }

    return allowed;
}

let allowedOrigins = getAllowedOrigins();

async function getStreamKey(stream) {
    return stream.managed_stream_key || (await db.getUserById(stream.user_id))?.stream_key;
}

function webrtcStreamHasActiveProducer(streamId) {
    const roomId = `stream-${streamId}`;
    const producers = webrtcSFU.getProducers(roomId);
    return producers.some((producer) => {
        const isConnected = ['connected', 'completed'].includes(producer.dtlsState) && ['connected', 'completed'].includes(producer.iceState);
        return !producer.paused && isConnected;
    });
}

async function hasActiveLiveFeed(stream) {
    if (!stream) return false;
    // OpenRestream holds the ingest (a mirrored session it confirmed recently): not stale.
    if (await require('./openre/mirror').hasLiveSession(stream.id)) return true;
    const streamKey = await getStreamKey(stream);
    if (stream.protocol === 'rtmp') {
        return !!streamKey && rtmpServer.isReceiving(streamKey);
    }
    if (stream.protocol === 'whip') {
        return whipHandler.hasActiveSessionsForStream(stream.id);
    }
    if (['webrtc', 'browser', 'screen'].includes(stream.protocol)) {
        return broadcastServer.isBroadcasterConnected(stream.id) || webrtcStreamHasActiveProducer(stream.id);
    }
    return false;
}

// ── Middleware ────────────────────────────────────────────────
app.set('trust proxy', 2); // Two hops: Cloudflare → nginx → Node

// A restore-drill instance answers reads only: 403 for every other method, on every path.
if (drill.enabled) app.use(drill.readOnly);

// RTMP FLV is now proxied same-origin via /api/streams/rtmp-proxy/:id.flv — no external CSP entry needed

// The hosted browser WHIP publisher (/whip-publisher.html) POSTs its SDP offer to the
// dedicated WHIP host when one is configured (whip.openvibe.live), which is a different
// origin from the page itself and would otherwise be blocked by connect-src 'self'.
// Resolved per request, not at boot: config.whip is (re)filled by the URL-registry refresh
// in start(), which runs after this middleware is built — a value captured here would be
// the env default, not the registry's. A duplicate 'self' is a valid no-op when unset.
const whipConnectSrc = () => (config.whip?.enabled && normalizeOrigin(config.whip?.publicUrl)) || "'self'";

// The channel page embeds the bound Bot robot's panel from the Bot origin (server/bot/embed.js), a
// different origin than the page, so frame-src must name it or the browser refuses the iframe. The
// flag and origin are process-level, and an unused origin never widens the policy when the flag is off.
const botEmbed = require('./bot/embed');
const botFrameSrc = botEmbed.enabled() ? [botEmbed.botOrigin()] : [];

app.use(helmet({
    contentSecurityPolicy: {
        directives: {
            defaultSrc: ["'self'"],
            // 'wasm-unsafe-eval' compiles WebAssembly and nothing else (no JavaScript eval): JSMPEG's decoder is WebAssembly,
            // and without it every JSMPEG stream showed no picture at all (12-10, the playback rig: "WebAssembly.instantiate()
            // violates the following Content Security policy directive").
            scriptSrc: ["'self'", "'unsafe-inline'", "'wasm-unsafe-eval'", "cdnjs.cloudflare.com", "cdn.jsdelivr.net", "https://openvibe.network", "https://jsmpeg.com", "https://static.cloudflareinsights.com"],
            // mediasoup-client is Live's own (/js/vendor/, 2026-11-19; esm.sh is no longer allowed). No other site's script
            // runs the camera: the go-live page's capture is Live's own copy of the shared core (/shared/ov-capture.js, 11-12).
            styleSrc: ["'self'", "'unsafe-inline'", "cdnjs.cloudflare.com", "fonts.googleapis.com"],
            fontSrc: ["'self'", "fonts.gstatic.com", "cdnjs.cloudflare.com"],
            // i.ytimg.com / i.vimeocdn.com carry media-request thumbnails. Without them
            // every queued item renders as a broken image, which is what the media
            // request tab was doing for every YouTube link.
            // https://i.imgur.com: the preview of your RobotStreamer page (public/js/page-there.js), whose pictures must be there.
            imgSrc: ["'self'", "data:", "blob:", "image.tmdb.org", "https://i.imgur.com", "https://openvibe.network", "https://openvibe.media", "cdn.frankerfacez.com", "cdn.betterttv.net", "cdn.7tv.app", "https://files.kick.com", "https://i.ytimg.com", "https://img.youtube.com", "https://i.vimeocdn.com", "https://openvibe.community", "https://static.klipy.com", "https://*.tenor.com", "https://*.giphy.com", "https://lh3.googleusercontent.com", "https://avatars.githubusercontent.com", "https://static-cdn.jtvnw.net"],   // paste screenshots (OpenVibe.Community owns pastes); KLIPY's GIFs (12-07); the pictures of people who sign in with Google, GitHub or Twitch, as the shared bar, feed and footer draw them (Codex's recheck of 12-09: four refused on the home after the Network's feed loaded)
            // https://cloudflareinsights.com is where Cloudflare Web Analytics' beacon (script-src static.cloudflareinsights.com) reports.
            // https://openvibe.chat: the channel chat's feed card asks Chat which feed a slot shows (public/js/chat.js).
            connectSrc: ["'self'", "wss:", "https://openvibe.design/api/v1/overlays/lint", "https://openvibe.network", "https://openvibe.chat", "https://openvibe.quest", "https://openvibe.events", "https://openvibe.media", "https://openvibe.games", "https://cdn.jsdelivr.net", "https://static.cloudflareinsights.com", "https://cloudflareinsights.com", whipConnectSrc],
            // VODs/clips play from openvibe.media (the /api proxies 302 there), which may
            // itself redirect to presigned B2/R2 object-store URLs or, for a B2 copy, to its
            // origin shield edge.openvibe.media — all must be allowed or the browser blocks
            // the media element (CSP checks every redirect hop).
            // data: — the mod TTS voice preview plays a data:audio/… URL; without it the browser
            // rejects the element ("no supported source") even though the backend returned audio.
            mediaSrc: ["'self'", "blob:", "data:", "https://openvibe.media", "https://edge.openvibe.media", "https://s3.us-west-004.backblazeb2.com", "https://*.backblazeb2.com", "https://*.r2.cloudflarestorage.com"],
            // https://openvibe.chat: the feed card above a channel's chat is Chat's embed (/embed/feed/:id).
            frameSrc: ["'self'", "https://openvibe.network", "https://openvibe.chat", "https://www.youtube.com", "https://www.youtube-nocookie.com", "https://player.vimeo.com", ...botFrameSrc],
            workerSrc: ["'self'", "blob:"],
            scriptSrcAttr: ["'unsafe-inline'"],
        },
    },
    crossOriginEmbedderPolicy: false,
}));
// The cross-site go-live widget + its SSE feed must be loadable from other OpenVibe
// origins (openvibe.network / openvibe.games), so relax CORP for just those two paths.
app.use((req, res, next) => {
    if (req.path === '/live-notify.js' || req.path === '/api/live-events') {
        res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
        res.setHeader('Access-Control-Allow-Origin', '*');
    }
    next();
});
// The shell's early hints (server/web/shell.js): the navbar, the theme loader, the first paint CSS and the app script
// start downloading in a 103, before the HTML arrives (Shared 4.164.0's worker, early hints and the manifest).
app.use(require('./web/sw').hints());
/**
 * Origin check. Exact allowlist first, then a strict suffix rule for the openvibe.tools
 * satellites. Parsed with URL() and matched on hostname + https so a lookalike such as
 * https://evil-openvibe.tools or http://x.openvibe.tools cannot slip through a naive
 * endsWith on the raw origin string.
 */
function isAllowedOrigin(origin) {
    if (allowedOrigins.has(origin)) return true;
    try {
        const u = new URL(origin);
        if (u.protocol !== 'https:') return false;
        return u.hostname === 'openvibe.tools' || u.hostname.endsWith('.openvibe.tools');
    } catch { return false; }
}

// The WHIP host answers WHIP only; its other paths go to the site (server/web/whip-host.js).
app.use(require('./web/whip-host').createWhipHostRedirect({ whipUrl: () => (config.whip?.enabled ? config.whip.publicUrl : null), siteUrl: () => config.baseUrl }));
// Shared public discovery takes no session and must not inherit the credentialed CORS allowlist.
require('./streaming/capabilities').mountPublicCapabilities(app, {
    config,
    contracts: require('openvibe-contracts'),
    readRuntime: () => ({
        drill: drill.enabled,
        sfu: webrtcSFU.ready === true && !!webrtcSFU.worker,
        broadcast: !!broadcastServer.wss,
        whip: whipHandler.available === true,
        rtmp: rtmpServer.hasIngestListener(),
    }),
});
// WHIP ingest is keyed by the stream key, not by a cookie, so it is open to every origin —
// that is what lets a static, backend-less site publish from the browser (docs/whip.md).
// It must therefore bypass the credentialed allowlist below, which would 403 the preflight.
app.use('/whip', whipHandler.whipCors);
// A WHEP player is usually on someone else's page (Node's latency probe, a third-party player), so /whep takes a view
// ticket, never a cookie, and is open to every origin for the same reason /whip is.
const whepHandler = require('./streaming/whep-handler');
app.use('/whep', whepHandler.whepCors);
// Views counted from openvibe.video's watch pages (a beacon from the viewer's browser): its own narrow
// origin rule and no cookie, so it sits before the credentialed allowlist too.
app.use('/api/views', require('./media-proxy/view-beacon').createViewBeacon({ rateLimit }));
// Real-user timings and script errors (server/web/rum.js): a same-origin beacon from public/js/ov-rum.js, kept only as
// aggregates (no address, account or user agent). Staff read GET /api/admin/rum; /metrics has live_rum_p75.
const rum = require('./web/rum').createRum();
app.use('/api/rum', rum.router);

// A refused origin is logged once an hour each: "null" (sandboxed frames, file:// pages, privacy redirects) arrived
// ~400 times a day and said nothing new after the first.
const _corsLogged = new Map();   // origin -> last logged at
app.use(require('./web/cors-allowlist').createAllowlistedCors({
    isAllowedOrigin,
    onRejected(origin) {
        const now = Date.now();
        if (!(now - (_corsLogged.get(origin) || 0) < 3600_000)) {
            if (_corsLogged.size > 500) _corsLogged.clear();
            _corsLogged.set(origin, now);
            console.warn(`[CORS] Rejected origin: "${origin}" | allowed: ${[...allowedOrigins].join(', ')} (+ *.openvibe.tools); repeats are not logged for an hour`);
        }
    },
}));
// ── CSP violation reports (from the report-only policy on HTML documents) ──
// Counted per directive + blocked origin and logged at most once a minute per key, so a noisy page
// cannot fill the journal. Counts are visible in /api/admin/diagnostics.
const _cspCounts = new Map();
const cspReportLimiter = rateLimit({ windowMs: 60_000, max: 120, standardHeaders: true, legacyHeaders: false, message: { error: 'Too many CSP reports' } });
app.post('/api/csp-report', cspReportLimiter, express.json({ type: ['application/csp-report', 'application/reports+json', 'application/json'], limit: '16kb' }), (req, res) => {
    try {
        const r = (req.body && (req.body['csp-report'] || (Array.isArray(req.body) && req.body[0] && req.body[0].body))) || {};
        const directive = String(r['violated-directive'] || r.effectiveDirective || 'unknown').split(' ')[0].slice(0, 40);
        let blocked = String(r['blocked-uri'] || r.blockedURL || 'inline');
        try { blocked = new URL(blocked).origin; } catch { blocked = blocked.slice(0, 40); }
        const key = `${directive} ${blocked}`;
        const e = _cspCounts.get(key) || { n: 0, loggedAt: 0 };
        e.n++;
        if (Date.now() - e.loggedAt > 60000) { e.loggedAt = Date.now(); console.warn(`[CSP report-only] ${key} (${e.n} so far)`); }
        _cspCounts.set(key, e);
        if (_cspCounts.size > 500) _cspCounts.delete(_cspCounts.keys().next().value);
    } catch { /* malformed report */ }
    res.status(204).end();
});
app.locals.cspCounts = _cspCounts;
app.use(express.json({ limit: '1mb', verify: (req, res, buf) => { req.rawBody = buf; } }));
app.use(express.urlencoded({ extended: true, limit: '256kb' }));
app.use(cookieParser());
app.use((err, req, res, next) => {
    if (err && err.message === 'Origin not allowed by CORS') {
        return res.status(403).json({ error: 'Origin not allowed' });
    }
    next(err);
});

// Rate limiting: /api/'s options, and why our own services on this host are not limited, are in web/api-limits.js.
const apiLimiter = rateLimit(require('./web/api-limits').apiLimiterOptions());
const authLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 20,
    standardHeaders: true,
    legacyHeaders: false,
    skipSuccessfulRequests: true,
    message: { error: 'Too many auth attempts, please try again later' },
});
const uploadLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 40,
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: 'Too many upload requests, please slow down' },
});
// ── Analytics Tracking ────────────────────────────────────────
const analyticsStore = require('./analytics/store').createAnalyticsStore({ drill: drill.enabled });
const analytics = analyticsStore.tracker;
app.locals.analytics = analytics;
if (!drill.enabled) app.use(analytics.middleware());
// P1 shared counting (plan-analytics-1219): env-gated, alongside Live's own analytics above; null until turned on.
const p1Analytics = createAnalyticsCollector({ config });
if (p1Analytics) app.use(p1Analytics);

app.use('/api/', apiLimiter);
// Per-actor limits on writes, by the person behind the token (server/net/actor-limits.js; roadmap WS-R task 4).
if (!drill.enabled) app.use('/api/', require('./net/actor-limits').createLiveActorLimits({ registry: metricsRegistry }));
app.use('/api/auth/login', authLimiter);
app.use('/api/auth/register', authLimiter);
app.use('/api/auth/avatar', uploadLimiter);
app.use('/api/thumbnails/live', uploadLimiter);
app.use('/api/vods/upload', uploadLimiter);
// Only rate-limit VOD upload chunk endpoint, not the read-only /live poll
app.use('/api/vods/stream/:streamId/chunk', uploadLimiter);
app.use('/api/vods/stream/:streamId/finalize', uploadLimiter);
app.use('/api/vods/clips', uploadLimiter);

// ── IP Ban Enforcement ───────────────────────────────────────
// Check if the requester's IP is globally banned. If so, return 404 for page requests
// and 403 for API requests. This makes the site appear to not exist for banned IPs.
// ── Ban page + owner exemption ───────────────────────────────
const escBanHtml = (t) => String(t ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const DEFAULT_BAN_REASON = 'Repeated disrespect toward the owner of this site. Permanent.';
// Ban enforcement runs on every request, including side-effect-free GET/HEAD reads (e.g. Media's transcript alias):
// the identity is resolved read-only, so it never creates/links an account or touches an API token's last_used_at.
/** The signed-in user for an HTTP request (token cookie / Bearer / API token), null for none; throws when it could not be read. */
async function readRequestUser(req) {
    const { extractToken, verifyToken, resolveNetworkUserReadOnly, authenticateApiTokenReadOnly } = require('./auth/auth');
    const token = extractToken(req);
    if (!token) return null;
    const apiUser = await authenticateApiTokenReadOnly(token);
    if (apiUser) return apiUser;
    const decoded = await verifyToken(token);
    return decoded ? await resolveNetworkUserReadOnly(decoded) : null;
}
/** Resolve the signed-in user for an HTTP request, cached per request; a read that fails counts as signed out. */
async function banRequestUser(req) {
    if (req._ovBanUser !== undefined) return req._ovBanUser;
    // The session read used to sit outside this try (an un-awaited promise), so a failing database rejected the caller.
    // A failed read is not cached: the ban page reads it again and answers "try again" instead of "signed out".
    try { req._ovBanUser = await readRequestUser(req) || null; } catch { return null; }
    return req._ovBanUser;
}
/** Admins (the site owner) pass IP / network bans — they may live on the same network as a banned person. */
async function isBanExemptAdmin(req) { const u = await banRequestUser(req); return !!(u && !u.is_banned && require('./auth/permissions').can(u, 'staff.limits.exempt')); }
function isBanExemptAdminUser(u) { return !!(u && !u.is_banned && require('./auth/permissions').can(u, 'staff.limits.exempt')); }
/** Paths a banned network may still reach: health, the ban page's assets, SSO (so an admin can sign in), WHIP (stream-key auth, checks bans itself). */
function banPassPath(p) {
    return p === '/api/health' || p === '/api/auth/health' || p === '/auth/health' || p.startsWith('/banned') || p.startsWith('/assets/') || p.startsWith('/api/auth/sso') || p === '/api/auth/callback' || p === '/api/auth/logout' || p.startsWith('/whip');
}
async function banNameFor(ban) {
    try { if (ban && ban.user_id) { const u = await db.getUserById(ban.user_id); if (u) return u.display_name || u.username; } } catch { /* */ }
    return null;
}
function renderBannedPage(req, res, { name, reason } = {}) {
    let html = '';
    try { html = require('fs').readFileSync(path.join(assets.PUBLIC_DIR, 'banned.html'), 'utf8'); } catch { html = '<h1>Banned</h1>'; }
    html = html
        .replace('{{HEADLINE}}', name ? `${escBanHtml(name)}, you are banned from OpenVibe.Live.` : 'You are banned from OpenVibe.Live.')
        .replace('{{REASON}}', escBanHtml(reason || DEFAULT_BAN_REASON));
    res.status(403).set('Cache-Control', 'no-store').type('html').send(html);
}

// How long a request waits for its network ban check (OPS-06). The read takes milliseconds; a stalled database
// pool waits up to 5 s for a connection, and every page (the home, /docs) waited with it. Past this, or when the
// read fails, the ban is unknown, and an unknown ban is not a permission: the request gets a quick 503 (no-store,
// Retry-After) instead of the page. Only banPassPath (health, sign-in, the ban page and its assets, WHIP, which
// checks bans itself) still goes through.
const BAN_CHECK_WAIT_MS = 900;
const BAN_UNKNOWN = Symbol('ban unknown');
/** The network ban row, null for none, or BAN_UNKNOWN when the read failed or took longer than BAN_CHECK_WAIT_MS. */
function readIpBan(ip) {
    return readWithinBanWait(() => db.getIpBan(ip, null));
}
/** read()'s answer, null for none, or BAN_UNKNOWN when it failed or took longer than BAN_CHECK_WAIT_MS. */
function readWithinBanWait(read) {
    let timer = null;
    const timeout = new Promise((resolve) => { timer = setTimeout(resolve, BAN_CHECK_WAIT_MS, BAN_UNKNOWN); timer.unref(); });
    const answer = Promise.resolve().then(read).then((value) => value || null, () => BAN_UNKNOWN);
    return Promise.race([answer, timeout]).finally(() => clearTimeout(timer));
}
/** The ban page's signed-in user: the row, null for signed out, or BAN_UNKNOWN when it could not be read in time. */
async function readBanPageUser(req) {
    if (req._ovBanUser !== undefined) return req._ovBanUser;
    const user = await readWithinBanWait(() => readRequestUser(req));
    if (user !== BAN_UNKNOWN) req._ovBanUser = user;
    return user;
}
let banUnknownWarnedAt = 0;
function refuseUnverifiedBan(req, res, { json = false } = {}) {
    if (Date.now() - banUnknownWarnedAt > 60000) {
        banUnknownWarnedAt = Date.now();
        console.warn('[Ban] network ban check could not be verified (database slow or failing): refusing requests with 503');
    }
    res.status(503).set({ 'Cache-Control': 'no-store', 'Retry-After': '5' });
    if (json) return res.json({ ok: false, error: 'Temporarily unavailable. Please try again.' });
    if (req.path.startsWith('/api/') || req.path.startsWith('/ws/')) return res.json({ error: 'Temporarily unavailable' });
    return res.type('text/plain').send('OpenVibe.Live is unavailable for a moment. Please try again shortly.');
}
app.use(async (req, res, next) => {
    // Skip health check so monitoring still works
    if (req.url === '/api/health') return next();
    // Banned network (single address or a whole home / carrier block). The site owner and admins
    // may share an address with a banned person, so a request that authenticates as a non-banned
    // admin passes; SSO + assets pass so an admin can sign in from a banned network and the ban
    // page can render. Everyone else on that network gets the ban screen (API: 403).
    try {
        const ipBan = await readIpBan(req.ip);
        if (ipBan === BAN_UNKNOWN) {
            // Fail closed: a ban that cannot be verified does not let the request through.
            if (!banPassPath(req.path)) return refuseUnverifiedBan(req, res);
        } else if (ipBan && !banPassPath(req.path) && !await isBanExemptAdmin(req)) {
            if (req.path.startsWith('/api/') || req.path.startsWith('/ws/')) {
                return res.status(403).json({ error: 'Access denied' });
            }
            return renderBannedPage(req, res, { name: await banNameFor(ipBan), reason: ipBan.reason });
        }
    } catch (e) {
        // Anything else that fails while deciding: still fail closed, never through.
        if (res.headersSent) return;
        if (!banPassPath(req.path)) return refuseUnverifiedBan(req, res);
    }
    // A browser that has been shown the ban screen keeps seeing it (cookie set by GET /banned),
    // signed in or not. Assets still load so the page itself can render.
    if (req.cookies && req.cookies.ov_banned === '1' && !req.path.startsWith('/banned') && !banPassPath(req.path)) {
        if (await isBanExemptAdmin(req)) { res.clearCookie('ov_banned'); res.clearCookie('ov_banned_name'); return next(); }
        if (req.path.startsWith('/api/') || req.path.startsWith('/ws/')) return res.status(403).json({ error: 'Account is banned' });
        return res.redirect(302, '/banned');
    }
    next();
});

// ── Static Files ─────────────────────────────────────────────
// Serve openvibe-shared browser assets at /shared/ — straight from node_modules/openvibe-shared,
// the OpenVibe.Shared release package.json pins (the public/ directory is read-only under
// systemd ProtectSystem=strict on production). The package lists its own browser files.
const sharedFiles = require('./web/shared-files');
const SHARED_BROWSER_FILES = sharedFiles.BROWSER;
const sharedServePath = sharedFiles.dir;
assets.setSharedDir(sharedServePath);
console.log(`[Server] /shared: serving ${SHARED_BROWSER_FILES.length} browser file(s) from ${sharedServePath}`);

{
    // Web-push service worker must be same-origin with scope "/" → expose it at the root.
    app.get('/openvibe-sw.js', (req, res) => {
        res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
        res.setHeader('Service-Worker-Allowed', '/');
        res.setHeader('Cache-Control', 'no-cache');
        res.sendFile(path.join(sharedServePath, 'openvibe-sw.js'));
    });
    // The shell the shared worker keeps in its cache (server/web/shell.js): the shared files every page loads, by content
    // hash, so the worker warms the shell without downloading a second copy of what the page already asks for.
    app.get('/ov-sw-manifest.json', (req, res) => {
        res.setHeader('Cache-Control', 'public, max-age=300');
        res.json(require('./web/sw').manifest());
    });
    // The share cards (og:image on every page), before the browser-file allowlist below.
    require('./web/share-cards').register(app);
    // Serve only the files the package lists for sites (scripts, stylesheets, fonts, images: server/web/shared-files.js),
    // never the entire package, each with its own Content-Type.
    // The tab icons Shared serves by itself (server/web/shared-favicon.js), before the file list below.
    require('./web/shared-favicon').register(app);
    // The app icons and manifest Shared builds (/shared/icons, /shared/manifest), and the old brand addresses that now
    // answer Shared's bytes (server/web/brand-family.js): before the file list below and before the public/ files.
    require('./web/brand-family').register(app);
    require('./web/theme-paint').register(app);
    app.use('/shared', (req, res, next) => {
        const fileName = path.basename(req.path);
        const type = sharedFiles.typeOf(fileName);
        if (!type) {
            return res.status(404).type('text/plain').send('Not found');
        }
        const filePath = path.join(sharedServePath, fileName);
        res.setHeader('Access-Control-Allow-Origin', '*');
        res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
        // Same deal as /js and /css: only a ?v= that matches the file's content hash is immutable.
        const hashed = Boolean(req.query.v) && req.query.v === assets.hashOf('/shared/' + fileName);
        res.setHeader('Cache-Control', cache.assetHeaders(req.originalUrl, { hashed }));
        if (hashed) res.setHeader('CDN-Cache-Control', cache.IMMUTABLE);
        res.setHeader('Content-Type', type);
        const urlPath = '/shared/' + fileName;
        if (assets.servedSmall(urlPath)) {
            return assets.sendSmall(res, () => res.status(503).type('text/plain').send('Unavailable'), filePath, urlPath, hashed ? req.query.v : null);
        }
        res.sendFile(filePath, (err) => {
            // A listed file that cannot be read is this server's fault, and passing: never a cacheable answer
            // (its headers above said immutable; Cloudflare kept a 404 navbar through a deploy on 2026-10-17).
            if (err && !res.headersSent) {
                res.removeHeader('CDN-Cache-Control');
                res.setHeader('Cache-Control', 'no-store');
                res.status(503).type('text/plain').send('Unavailable');
            }
        });
    });
}

const soundsPath = path.join(assets.PUBLIC_DIR, 'assets/sounds');
app.use('/assets/sounds', express.static(soundsPath, {
    fallthrough: false,
    setHeaders(res) {
        res.setHeader('Cache-Control', 'public, max-age=300');
    },
}));

// JS/CSS/HTML caching — see server/web/assets.js.
//
// Asset URLs in every HTML document are rewritten to ?v=<content hash> when the document is served,
// so nobody bumps a ?v= counter by hand any more. A request whose ?v= matches the current bytes is
// immutable for a year at the browser and at Cloudflare; a request for an earlier release's hash is
// served from that release's directory when it still exists; anything else is served no-cache so no
// cache can pin the wrong bytes under that URL. HTML is always no-cache — it names the versions.
const noCacheHeaders = assets.setNoCache;
const assetOpts = { etag: true, lastModified: true, setHeaders: assets.staticHeaders };
// The players' libraries (hls.js, flv.js), kept here at one version each, the version in the file's name: such a name
// never changes its bytes, so it is immutable for a year. They were fetched from cdn.jsdelivr.net as @latest, which
// sent every viewer whatever was published last (the unminified build) from a third party (2026-11-18).
app.use('/js/vendor', express.static(path.join(assets.PUBLIC_DIR, 'js', 'vendor'), {
    index: false, fallthrough: false, dotfiles: 'deny', immutable: true, maxAge: '365d',
    setHeaders: (res, file) => { res.setHeader('X-Content-Type-Options', 'nosniff'); if (!/-\d+\.\d+\.\d+\.min\.js$/.test(file)) res.setHeader('Cache-Control', 'public, max-age=300'); },
}));
app.use('/js', assets.versionedStatic('/js'), express.static(path.join(assets.PUBLIC_DIR, 'js'), assetOpts));
// The first-paint subset of style.css is generated (server/web/critical-css.js), so it is served before the static mount.
for (const url of Object.keys(require('./web/critical-css').SUBSETS)) app.get(url, assets.serveCoreCss);
app.use('/css', assets.versionedStatic('/css'), express.static(path.join(assets.PUBLIC_DIR, 'css'), assetOpts));
// Page markup that is fetched when a route is first opened instead of shipping inside index.html.
app.get('/fragments/home-app-row.html', require('./web/home-app-row').serve);
app.use('/fragments', assets.versionedStatic('/fragments'), express.static(path.join(assets.PUBLIC_DIR, 'fragments'), { ...assetOpts, fallthrough: false }));
// SEO: per-route <head> meta/OG/JSON-LD injection + dynamic sitemap. MUST be before the public
// static below (so it can intercept "/") and before the SPA catch-all. Only touches the SPA
// HTML routes (home, the vods/clips/pastes lists, channels, recaps); everything else falls through.
// Pastes live on openvibe.community and recordings and clips on openvibe.video: /p/<slug>, /vod/<id> and
// /clip/<id> 301 there, mounted before SEO so crawlers and people get the same redirect and one canonical page.
require('./web/paste-handover').register(app);
require('./web/video-handover').register(app);
// Moved and guessed pages: /how-it-works, /how-openvibe-works, /feed → OpenVibe.Network; /videos, /recordings → /content.
require('./web/moved-pages').register(app);
// Terms, Privacy and DMCA from openvibe-shared/legal (profile streaming); the old addresses of Live's own pages 301 to
// /terms, /privacy and /dmca. Before the standalone .html pages, the static files and the SPA fallback.
require('./web/legal-pages').register(app);
app.use(require('./auth/usernames').channelGuard);
try { require('./seo').register(app); } catch (e) { console.warn('[SEO] not registered:', e.message); }
// The menu's network cards (frame.menu-card@1): the "Live now" rail every site's Frame can show. Public, CORS *,
// 30 s cache; it reads only the rows GET /api/streams already serves anonymously.
app.get('/.well-known/openvibe-menu.json', require('./menu-card').handler);
// The agent layer (openvibe-shared/agent-layer): /.well-known/agent.json, and the Markdown twins of the home,
// channel pages and VOD/clip lists. Mounted after the SEO middleware, so a browser keeps the page's own head and
// cache (which now names the twin) and only a twin request reaches this renderer; before the static files and the
// SPA fallback, so an unknown .md is a 404 rather than a page. A doc's twin is its own Markdown file (AGT-5).
app.get(['/docs.md', '/docs/:name.md'], require('./docs/routes').sendTwin);
require('./agent-pages').mount(app);
// Standalone HTML pages (popout chat, kiosk, legal, OBS overlays…) go through the same asset rewrite
// as the SPA shell, so their script and stylesheet URLs can never drift out of date again.
app.use((req, res, next) => {
    if ((req.method !== 'GET' && req.method !== 'HEAD') || !req.path.endsWith('.html')) return next();
    if (!sendDocument(res, req.path.slice(1))) return next();
});
// index: false — "/" must reach sendDocument (the SPA fallback), never the raw index.html with its
// unfilled route markers and unversioned asset URLs (a request without Accept: text/html skips SEO).
// /live-notify.js is loaded at this fixed address by other OpenVibe sites on every page view (~980 full downloads in
// three hours on 2026-10-17 at the default max-age=0): five minutes fresh, then served stale while it revalidates, so
// a change still reaches every site within minutes.
const LIVE_NOTIFY_CACHE = 'public, max-age=300, stale-while-revalidate=86400';
app.use(express.static(assets.PUBLIC_DIR, { index: false, setHeaders: (res, filePath) => {
    if (filePath.endsWith('.html')) {
        noCacheHeaders(res);
        applyStandaloneCsp(res, documentProfile(path.relative(assets.PUBLIC_DIR, filePath)));
    }
    else if (path.basename(filePath) === 'live-notify.js') res.setHeader('Cache-Control', LIVE_NOTIFY_CACHE);
} }));

// Ensure data directories exist (all under the data directory, server/paths.js). VOD/clip/paste/
// thumbnail files live in OpenVibe.Media now; what remains is Live-local state (live thumbs, emotes,
// avatars, offline screens) + the local song-request media cache.
[paths.dataDir(), paths.data('live-thumbs'), paths.data('emotes'), paths.data('avatars'), paths.data('offline'), paths.data('media'), paths.data('media', 'cache')].forEach(fullPath => {
    if (!fs.existsSync(fullPath)) fs.mkdirSync(fullPath, { recursive: true });
});

// Serve locally-cached song-request media files (media player page)
// Locally cached song-request media. Only the cache subtree is public: this directory has held
// operational files before (the yt-dlp cookie jar, which was therefore downloadable by anyone),
// and a static mount over a directory that other code writes into is a standing invitation.
app.use('/media', express.static(paths.data('media'), {
    dotfiles: 'deny',
    index: false,
    setHeaders: (res) => res.setHeader('X-Content-Type-Options', 'nosniff'),
}));

// AI moment frames are eligible only while their exact thumbnail is published, and a stream's frames leave with its
// recording (media-proxy/hidden-streams.js). Every answer is private, no-store: no cache keeps one after it goes.
app.use('/data/ai-moments', require('./ai/moment-frames').createRoutes({ db, media: require('./media-client') }));

// OpenVibe.Media → Live outcomes (vod.ready / clip.ready …): the OpenVibe.Events delivery of
// media.vod.* / media.clip.* / media.storage.* (MEDIA_EVENTS_SECRET), applied once per outcome
// (server/media-proxy/outcomes.js). Mounted BEFORE the /internal router because it authenticates
// with an HMAC signature, not X-Internal-Key.
app.post('/internal/media-events', require('./media-proxy/media-events').handler);
// Network identity events (signed out everywhere, password changed, banned): Live refuses older tokens.
app.post('/internal/network-events', require('./auth/network-events').handler);
// OpenVibe.Billing's settlements and subscription changes, told to the people they concern once Billing is the
// ledger (server/monetization/billing-events.js; LIVE_EVENTS_SECRET, before /internal like the others).
app.post('/internal/billing-events', require('./monetization/billing-events').handler);
// OpenVibe.Tips' settled tips → the channel's donation goal and tip history (server/tips/tips-events.js; Tips posts
// its own chat lines to OpenVibe.Chat).
app.post('/internal/tips-events', require('./tips/tips-events').handler);
// OpenVibe.Events → Live: OpenRestream session lifecycle mirrored into `streams` (signed delivery,
// OPENRE_EVENTS_SECRET; server/openre/mirror.js). Also before /internal (no X-Internal-Key).
app.post('/internal/openre-events', require('./openre/mirror').webhookHandler);

// Internal (server-to-server) routes — allow openvibe.network to call into this service
// Summary numbers for the Network's navigation service (ordering sites by real use).
// A service token with live.analytics.read (loopback only); totals and opt-in aggregate daily counts, never raw events.
// The window's totals from the daily rollups, one computation per window per 10 minutes (./analytics/summary-cache).
const { createSummaryCache, rollupSummary, createSummaryHandler } = require('./analytics/summary-cache');
const analyticsSummary = createSummaryCache((days) => rollupSummary(db.getDb(), { days, daily: true }));
app.get('/internal/analytics-summary', require('./net/service-guard').guard('live.analytics.read'), createSummaryHandler(analyticsSummary));

// OpenVibe.Chat reads Live data and asks for side effects here, with Network service tokens
// (server/chat/live-context-routes.js); mounted before the X-Internal-Key routes below.
const chatLiveContext = require('./chat/live-context-routes');
app.use('/internal/chat-context', chatLiveContext.contextRouter);
app.use('/internal/chat-effects', chatLiveContext.effectsRouter);
// OpenVibe.Tips announces settled tips in the creator's chat here (service token, live.tips_delivery.write).
app.use('/internal/tips', require('./tips/delivery-routes'));
// The canonical channel/owner resolver for other services (roadmap D20; service token, live.lineage.resolve).
app.use('/internal/lineage', require('./lineage/routes'));
// MediaHub's grant-checked, absence-only check. The ordinary Rundown routes are unchanged.
app.use('/internal/rundown', require('./rundown/status-routes').createStatusRouter({
    readCurrentSourcePublic: require('./media-client').rundownSourceAuthority,
}));
app.use('/internal', require('./internal/routes'));


app.use('/data/avatars', require('./media/avatar-files')(paths.data('avatars')));

// Old relative paste URLs on THIS origin: screenshot bytes still live on the Media public host;
// raw text is served by OpenVibe.Community, the paste's home.
app.get('/p/:slug/screenshot', (req, res) => {
    res.set('Cache-Control', 'public, max-age=300');
    res.redirect(302, `${mediaClient.MEDIA_PUBLIC_URL}/p/${encodeURIComponent(req.params.slug)}/screenshot`);
});
app.get('/p/:slug/raw', (req, res) => {
    res.redirect(302, `${require('./web/paste-handover').communityUrl()}/p/${encodeURIComponent(req.params.slug)}/raw`);
});

// Offline-screen assets (channel offline background: webp images + transcoded webm). A sized copy of a picture
// (<name>.w480|w828|w1280.webp, server/web/offline-sizes.js) is made the first time it is asked for, then served here.
app.use('/data/offline', require('./web/offline-sizes').middleware({ dir: paths.data('offline'), sharp: (() => { try { return require('sharp'); } catch { return null; } })() }));
app.use('/data/offline', express.static(paths.data('offline'), {
    maxAge: '1h',
    setHeaders: (res, filePath) => {
        res.setHeader('X-Content-Type-Options', 'nosniff');
        res.setHeader('Content-Disposition', 'inline');
        if (filePath.endsWith('.webm')) res.setHeader('Content-Type', 'video/webm');
        else if (filePath.endsWith('.webp')) res.setHeader('Content-Type', 'image/webp');
    },
}));

// ── API Routes ───────────────────────────────────────────────
// The network-wide sign-in canary probes <origin>/auth/health (OpenVibe.Host docs/auth-health.md); Live's own auth
// API stays under /api/auth, where /api/auth/health also answers.
app.get('/auth/health', authRoutes.health);
app.use('/api/auth', authRoutes);
// The signed-in person's picture-in-picture layout, in their Network account (server/me/routes.js); 404 until the
// pinned contracts carry live.layout, so the browser's own copy keeps working.
app.use('/api/me', require('./me/routes').createLayoutRouter());
// The Overlays tab's cards, arranged by the person and kept in their Network account (LIVE_ARRANGE_OVERLAYS, off: 404).
app.use('/api/me/arrange', require('./me/arrange').createArrangeRouter());
app.use('/api/me/elements', require('./elements/routes').ownerRouter);   // the streamer's element library (Elements, stage 1)
app.use('/api/bench-stream', require('./bench-stream/routes'));
// Channel ↔ OpenVibe.Bot robot binding (LIVE_BOT_EMBED, off by default: the route answers 404).
app.use('/api/streams', require('./bot/routes'));
// Your page on other sites (LIVE_PAGES_ELSEWHERE, off by default: the routes answer 404).
app.use('/api/streams', require('./profiles-elsewhere/routes'));
// Agent streams (Agent Streams S1): /api/streams/agent/* — the resource, its tickets, the curtain, the frames. Mounted
// before the slot/stream router so its paths are never read as a stream id.
app.use('/api/streams/agent', require('./agent-streams/routes'));
app.use('/api/streams', streamRoutes);
// The sharing system's HTTP surface (the Share sheet's access part) for agent streams, at /api/v1/<kind>/<id>/share.
// Built on the first request, not at load (the database opens at boot), and absent when the pinned openvibe-sdk
// predates `share`; then only the owner can open a private stream, which fails closed.
let _shareRouter;
function shareRouterFor(req, res, next) {
    if (!req.path.startsWith('/api/v1/')) return next();
    if (_shareRouter === undefined) {
        const sharing = require('./agent-streams/sharing');
        _shareRouter = sharing.router({
            authenticate: async (request) => {
                await require('./auth/auth').optionalAuth(request, null, () => {});
                if (!request.user) return null;
                const subject = await require('./agent-streams/auth').viewerSubject(request.user);
                if (!subject) return null;
                return { subject: { type: 'user', id: subject }, staff: ['global_mod', 'admin'].includes(request.user.role) };
            },
            describe: async (ref) => {
                // The Rundown's episodes are shared the same way (kind 'rundown-episode'): the sheet only asks, the
                // service decides (server/rundown/sharing.js).
                if (ref.kind === 'rundown-episode') return require('./rundown/sharing').describe(ref);
                const stream = await require('./agent-streams/service').getByPublicId(ref.id);
                return stream ? {
                    title: stream.title,
                    link: `https://openvibe.live/@${encodeURIComponent(stream.username)}/agents/${stream.public_id}`,
                    roles: ['viewer'],
                    audiences: ['private', 'link', 'people'],
                    transferable: false,
                } : {};
            },
        }) || null;
    }
    if (!_shareRouter) return next();
    // A Rundown episode's audience changed: its kept anonymous pages go once the change is committed.
    require('./rundown/sharing').watchShareWrite(req, res);
    // An agent stream's share taken back: that person's view tickets stop once the change is committed.
    require('./agent-streams/sharing').watchShareWrite(req, res);
    return _shareRouter(req, res, next);
}
app.use(shareRouterFor);
// Cross-site "streamer went live" SSE feed (consumed by /live-notify.js everywhere).
const liveEvents = require('./streaming/live-events');
app.get('/api/live-events', (req, res) => liveEvents.subscribe(req, res));
// OpenVibe.Chat owns the chat REST routes (/api/chat/, /api/dm/, /api/tts/, /api/sounds); nginx
// sends them there, so Live mounts none of them.
app.use('/api/funds', monetizationRoutes);
app.use('/api/coins', coinsRoutes);
app.use('/api/payments', require('./monetization/payments-routes'));
app.use('/api/cosmetics', cosmeticsRoutes);
// Live's VOD and clip pages in OpenVibe.Search follow every change made here (events/search-media-documents.js).
const searchMedia = require('./events/search-media-documents');
app.use('/api/vods', searchMedia.afterChange('vod'), vodRoutes);
app.use('/api/clips', searchMedia.afterChange('clip'), clipRoutes);
app.use('/api/v1/views', require('./media-proxy/view-counts').createViewCounts());
app.use('/api/v1/views', require('./report-views/card').createViewsCard());   // the dashboard's share card (off: LIVE_DASHBOARD_SHARE_CARD)
app.use('/api/chat-ai', require('./ai/chat-ai-routes'));
app.use('/api/rundown', require('./rundown/routes'));        // what streamers talked about, written up (docs/rundown.md)
app.use('/api/today', require('./today/routes').createTodayRoutes());   // a channel's schedule, read from OpenVibe.Today
app.use('/api/recap', require('./recap/routes'));            // after-show reports (docs/recap.md)
app.use('/api/social', require('./social/routes').router);   // channel social links and their previews (server/social/)
app.get('/embed/x-timeline', require('./social/routes').xTimelinePage);
// An agent stream's embed for the task page and the Dock (Agent Streams S1): standalone, first-party frames only.
app.get('/embed/agent/:id', require('./agent-streams/pages').embed);
app.get('/embed/:username', require('./streaming/channel-embed').page);
// A stream's popout: only its picture and sound, the whole window, a volume (12-02; a browser source or a window).
app.get(['/@:username/popout', '/@:username/:slot/popout'], require('./streaming/channel-embed').popout);
app.use('/api/cam', require('./cam/routes'));                // the cam button: a viewer takes a still of a live stream
app.use('/api/comments', commentRoutes);
// Step 8's operator view: why each kind is (not) advertised, behind the admin guard.
require('./streaming/capabilities').mountAdminCapabilities(app, {
    config,
    contracts: require('openvibe-contracts'),
    requireAuth,
    requireAdmin: permissions.requireAdmin,
    readRuntime: () => ({
        drill: drill.enabled,
        sfu: webrtcSFU.ready === true && !!webrtcSFU.worker,
        broadcast: !!broadcastServer.wss,
        whip: whipHandler.available === true,
        rtmp: rtmpServer.hasIngestListener(),
    }),
});
app.use('/api/admin/openre', require('./openre/routes'));
// The Rundown's episode pictures: owner-only settings before the general admin router (which also serves /api/admin).
app.use('/api/admin/rundown', require('./rundown/admin').router);
app.use('/api/admin', adminRoutes);
app.use('/api/mod', require('./admin/mod-routes'));
app.use('/api/mod', require('./admin/archive-requests-routes').createArchiveRequestsRouter());
app.use('/api/robotstreamer', robotStreamerRoutes);
app.use('/api/restream', restreamRoutes);
// Stream thumbnails are public pictures other OpenVibe sites show (the network's front door lists who is live), so
// they may be embedded cross-site; everything else keeps helmet's same-origin resource policy.
app.use('/api/thumbnails', (req, res, next) => { res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin'); next(); }, thumbnailRoutes);
app.use('/api/themes', themeRoutes);
app.use('/api/ai-viewers', require('./ai/viewers/routes'));
app.use('/api/vibe', require('./ai/vibe-routes'));
app.use('/api/powerchat', require('./integrations/powerchat-routes'));
app.use('/api/overlay', require('./overlay/routes'));        // the overlay alert feed: the streamer's own test alert
app.use('/api/channels', require('./elements/routes').channelRouter);   // the Viewer Deck and its presses (Elements, stage 1)
app.use('/api/meta', metaRoutes);
app.use('/api/pastes', pasteRoutes);
app.use('/api/content', require('./content/routes'));    // Content (people's work) + Moments (AI) feeds
app.use('/api/search', require('./search/routes').createSearchRouter());   // /search page → OpenVibe.Search (Live's channels, VODs, clips)
app.use('/api/home', require('./home/routes'));
app.use('/api/i18n', require('./i18n/routes'));                 // on-demand translation for viewers (any line → your language)
app.use('/api/kiosk', require('./kiosk/routes'));
// Song-request queue (watch-party) — stays Live-local (OpenVibe.Media does not
// carry the downloader/queue subsystem). Spends OpenCoins via the Network wallet.
app.use('/api/media', require('./media/routes'));
// Privacy proxy for third-party images (offline-screen HTML, panels): fetched server-side so a
// viewer's IP/UA never reaches a host a streamer chose. SSRF-guarded, image-only, cache-forever.
app.use('/api/img-proxy', require('./media/external-image-proxy'));
// Vibe coding feeds moved to OpenVibe.Chat (2026-10-24, its server/feeds/): the old routes say where they went. A page
// of the previous release still asks for a slot's feed; it gets one that is off, so its widget stays hidden (N-1).
const VIBE_CODING_OFF = Object.freeze({ enabled: 0, widget_title: 'Vibe Coding', viewer_depth: 'standard', show_prompts: 1, show_responses: 1, show_thinking: 0, show_tool_calls: 1, show_tool_arguments: 0, show_file_events: 1, show_file_snippets: 0, redact_file_paths: 1, paused: 0, delay_ms: 0, max_events: 18, max_prompt_chars: 220, max_response_chars: 360, max_thinking_chars: 140, max_tool_chars: 140, max_snippet_chars: 140 });
app.get('/api/vibe-coding/channel/:username/:slot/events', (req, res) => res.json({ managed_stream: null, live_stream_id: null, settings: VIBE_CODING_OFF, publisher: null, events: [], moved_to: 'https://openvibe.chat/feeds' }));
app.use('/api/vibe-coding', (req, res) => res.status(410).json({ error: 'Vibe coding feeds moved to OpenVibe.Chat', moved_to: 'https://openvibe.chat/feeds', api: 'https://openvibe.chat/api/chat/feeds' }));
// Previous Live clients still request the retired daily secret during the mixed-version window.
// Keep its empty state and validation responses for one release, without restarting the feature.
app.get('/api/easter-egg/daily', (_req, res) => res.json({ egg: null }));
app.post('/api/easter-egg/solve', (req, res) => {
    if (!req.body || !req.body.sequence) return res.status(400).json({ error: 'sequence required' });
    return res.status(410).json({ error: 'Daily secret retired', moved_to: 'https://openvibe.quest/' });
});
app.post('/api/easter-egg/reveal', (_req, res) => res.status(403).json({ error: 'No daily secret is active' }));
const analyticsRoutes = require('./streaming/analytics-routes');
app.use('/api/analytics', analyticsRoutes);
const newsRoutes = require('./news/news-routes');
app.use('/api/news', newsRoutes);

// ── Internal Analytics API ───────────────────────────────────
// Called by openvibe-tools admin panel to fetch this service's analytics
app.get('/api/admin/analytics', requireAuth, permissions.requireAdmin, async (req, res) => {
    try {
        const days = Math.min(parseInt(req.query.days) || 30, 365);
        const hours = req.query.hours ? Math.min(parseInt(req.query.hours), 8760) : null;
        res.json({ ok: true, analytics: await analytics.getStats({ days, hours }) });
    } catch (err) {
        res.status(500).json({ ok: false, error: err.message });
    }
});
app.get('/api/admin/analytics/bots', requireAuth, permissions.requireAdmin, async (req, res) => {
    try {
        const days = Math.min(parseInt(req.query.days) || 30, 365);
        res.json({ ok: true, bots: await analytics.getBotAnalysis(days) });
    } catch (err) {
        res.status(500).json({ ok: false, error: err.message });
    }
});

// Which client code is current (server/web/assets.js clientRelease): a tab open across a deploy asks, and loads its next
// page in full when it is running older code (public/js/app.js).
app.get('/api/client-release', (req, res) => {
    res.set('Cache-Control', 'no-store');
    res.json({ release: assets.clientRelease() });
});

// ── Health Check ─────────────────────────────────────────────
app.get('/api/health', (req, res) => {
    res.json({
        status: 'ok',
        name: 'OpenVibe.Live',
        version: '1.0.0',
        uptime: process.uptime(),
        chat_connections: chatDelivery.getTotalConnections(),
    });
});

/**
 * GET /api/ready — readiness, which is not the same thing as liveness.
 *
 * /api/health answers "is a process listening". That is true from the moment the socket is
 * accepted, which during a deploy is *before* the database is open and before the request paths
 * this server actually serves will work. A deploy script that waits on /api/health therefore
 * declares success while the site is still returning errors.
 *
 * This answers "can this process serve a real request": the database responds, the schema is
 * initialised, and boot has completed. 503 until all of that is true, so a health gate can be a
 * genuine gate.
 */
let _bootComplete = false;
// The shared navbar loads /shared/release-watch.js, which polls this and prompts open tabs after a
// deploy; it never reloads a tab that is watching, broadcasting or typing. GET /release.json, and
// POST /release-metrics: open tabs' update reports into /metrics (release_client_updates_total).
release.mount(app, { registry: metricsRegistry });

// Required: boot finished and the database answers. Optional (a failure is "degraded", still 200):
// the WebRTC SFU, OpenVibe.Media and the Network signing key — Live serves channels, chat and RTMP
// without them, so they must neither pass silently nor take the whole service out of rotation.
const readiness = observability.createLiveReadiness({
    release,
    bootComplete: () => _bootComplete,
    dbQuery: async () => await db.get('SELECT 1 AS ok'),
    sfuReady: () => webrtcSFU.ready === true && !!webrtcSFU.worker,
    mediaPlane: () => webrtcSFU.mediaPlaneStatus(),
    // A drill asks no other service anything, Media's health included.
    mediaUrl: drill.enabled ? null : mediaClient.MEDIA_URL,
    networkKey: () => require('./auth/auth').networkKeysLoaded(),
    drill: drill.enabled,
});
app.get('/api/ready', readiness.handler);

observability.registerDomainGauges(metricsRegistry, {
    liveStreams: async () => (await db.getLiveStreams()).length,
    wsServers: { broadcast: broadcastServer },
    outboxStatus: async () => await require('./events/stream-events').counts(),
});
metricsRegistry.gauge({ name: 'live_rum_p75', help: 'Real-user p75 per page kind and device class (ms; cls unitless), from the newest beacons', labelNames: ['metric', 'page', 'device'], collect: () => rum.p75Gauge() });
metricsRegistry.gauge({ name: 'live_rum_hangs', help: 'Frames of 2 s or more visitors had, by page kind, device class and the script that ran longest in them (the ten most frequent)', labelNames: ['page', 'device', 'on'], collect: () => rum.hangsGauge() });
metricsRegistry.gauge({ name: 'live_rum_died', help: 'Pages that ended while showing with no pagehide (a hang\'s Exit, a crash), reported by the tab\'s next load', labelNames: ['page', 'device'], collect: () => rum.diedGauge() });
metricsRegistry.gauge({ name: 'live_rum_errors', help: 'Script errors visitors reported since this process started: the ten most frequent messages', labelNames: ['message', 'page', 'browser'], collect: () => rum.errorsGauge() });
app.get('/api/admin/rum', requireAuth, permissions.requireAdmin, (req, res) => { res.set('Cache-Control', 'no-store'); res.json(rum.snapshot()); });
// The same snapshot for the host, direct loopback only like /metrics (nginx refuses /metrics* from outside).
app.get('/metrics/rum', (req, res) => {
    if (!require('openvibe-shared/metrics').isLoopbackDirect(req)) return res.status(404).json({ error: 'Not found' });
    res.set('Cache-Control', 'no-store'); res.json(rum.snapshot());
});
// The reservoirs survive restarts: app_state rum_state (numbers only), saved every 5 minutes and at shutdown. They are
// read back once the database is open (start(), after initDb). Read at module load, the read always failed before the
// pool existed, and the first save then overwrote the stored reservoirs with what had arrived since boot: every
// deploy emptied them (2026-10-20: about 17 samples kept of ~1,000 beacons in three days). Nothing is saved until the
// read has succeeded, so a failed read can never overwrite what is stored.
let rumRestored = false;
async function restoreRum() {
    let raw;
    try { raw = await db.getState('rum_state'); } catch (err) { console.warn('[RUM] could not read the saved reservoirs:', err.message); return; }
    try { rum.restore(JSON.parse(raw || 'null')); } catch { /* a malformed save: start empty */ }
    rumRestored = true;
    require('./utils/jobs').every('rum-save', 5 * 60_000, () => db.setState('rum_state', JSON.stringify(rum.state())));
}

// ── Updates / Changelog ──────────────────────────────────────
const { execFile } = require('child_process');
// Through the `current` link in the release layout (OV_APP_ROOT, as the static files): a static-only release does not
// restart this process, and __dirname is still the release it booted from (the list stopped at that release's commit).
const REPO_DIR = process.env.OV_APP_ROOT || path.resolve(__dirname, '..');

/**
 * GET /api/updates — recent commit history for the updates page.
 *
 * This used to shell out with execSync on the request path. execSync blocks the entire event
 * loop: for however long git takes — up to its 5s timeout — no other request on the box is
 * served, no WebSocket frame is read, and no chat message is delivered. The home page fetches
 * this on every load, so a cold git call after a deploy stalled everyone at once.
 *
 * Now: one async read, memoised, shared by concurrent callers. The history only changes when we
 * deploy, so a minute of staleness is free.
 */
const UPDATES_TTL_MS = 60_000;
let _updatesCache = { at: 0, commits: null, inflight: null };
function readCommits(limit) {
    if (_updatesCache.commits && Date.now() - _updatesCache.at < UPDATES_TTL_MS) {
        return Promise.resolve(_updatesCache.commits);
    }
    // Coalesce: a burst of first-loads after a deploy must not spawn a git process each.
    if (_updatesCache.inflight) return _updatesCache.inflight;
    _updatesCache.inflight = new Promise((resolve) => {
        // -c safe.directory=*: the release layout's worktrees are root-owned; the service user only reads them.
        execFile('git', ['-c', 'safe.directory=*', '--no-pager', 'log', '--pretty=format:%H||%h||%s||%an||%aI', `-${limit}`],
            { cwd: REPO_DIR, encoding: 'utf8', timeout: 5000, maxBuffer: 1024 * 1024 },
            (err, stdout) => {
                _updatesCache.inflight = null;
                if (err) return resolve(_updatesCache.commits || null);
                const commits = String(stdout).trim().split('\n').filter(Boolean).map(line => {
                    const [hash, short, subject, author, date] = line.split('||');
                    return { hash, short, subject, author, date };
                });
                _updatesCache = { at: Date.now(), commits, inflight: null };
                resolve(commits);
            });
    });
    return _updatesCache.inflight;
}
// A run of deploys in a line, for chat's deploy card (12-15; server/chat/deploy-summary.js).
app.use('/api/updates', require('./chat/deploy-summary').router);
app.get('/api/updates', async (req, res) => {
    const limit = Math.min(Math.max(parseInt(req.query.limit) || 30, 1), 100);
    // Always read the widest window we serve, so one cache entry answers every limit.
    const commits = await readCommits(100);
    if (!commits) return res.status(503).json({ error: 'Update history unavailable' });
    res.set('Cache-Control', 'public, max-age=60');
    res.json({ commits: commits.slice(0, limit) });
});

/**
 * POST /api/admin/broadcast — admin sends a message to all chat clients.
 * Body: { type: 'system'|'server_restart'|'update', message, summary, url }
 */
app.post('/api/admin/broadcast', requireAuth, permissions.requireAdmin, async (req, res) => {
    try {
        const { type = 'system', message, summary, url } = req.body;
        if (!message && !summary) return res.status(400).json({ error: 'message or summary required' });
        await require('./chat/chat-delivery').event({ kind: 'all' }, {
            type,
            message: message || summary,
            summary,
            url,
            timestamp: new Date().toISOString(),
        });
        res.json({ ok: true, clients: chatDelivery.getTotalConnections() });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});



// ── Docs ─────────────────────────────────────────────────────
// docs/*.md rendered as HTML at /docs/<name> (+ /docs/<name>.md) with GitHub-compatible
// heading anchors, so https://openvibe.live/docs/whip#publishing-from-a-browser is a
// link people can be sent to without leaving the site.
app.use('/docs', require('./docs/routes'));

// ── OBS Overlay Widgets ──────────────────────────────────────
// Modular system: /obs/<widget>/<username>
// Each widget is a standalone HTML page designed for OBS browser sources.
app.get('/obs/chat/:username', (req, res) => {
    sendDocument(res, 'obs/chat.html');
});

// Scenes in the streamer's look (plan L45): Starting soon, Be right back and Thanks for watching, as browser sources.
app.get(/^\/obs\/scene\/(starting|brb|ending)\/[A-Za-z0-9_.-]{1,40}\/?$/, (req, res) => {
    sendDocument(res, 'obs/scene.html');
});

// The moments of a stream in the streamer's look (plan L45): follows, tips, subs, raids and goals as they happen.
app.get(/^\/obs\/alerts\/[A-Za-z0-9_.-]{1,40}\/?$/, (req, res) => {
    sendDocument(res, 'obs/alerts.html');
});

// The viewer count (12-16): the total across OpenVibe and every restream platform, or each platform with its logo.
//   /obs/viewers/<username>[/<slot>]?show=total|platforms&logos=0&bg=1&size=<px>&label=0&align=left|center|right
app.get(/^\/obs\/viewers\/[A-Za-z0-9_.-]{1,40}(?:\/[A-Za-z0-9_.-]{1,80})?\/?$/, (req, res) => {
    sendDocument(res, 'obs/viewers.html');
});

// New overlay routes — per-slot and global
app.get('/overlay/chat/:username/:slotIdOrSlug', (req, res) => {
    sendDocument(res, 'obs/chat.html');
});
app.get('/overlay/chat/:username', (req, res) => {
    sendDocument(res, 'obs/chat.html');
});

app.get('/media/:username', (req, res) => {
    sendDocument(res, 'media-player.html');
});

// DM notifications sent before 2026-09-23 linked to /dm/<conversation id>, a page Live never had;
// open the shared Dock on Live for these older links.
app.get(/^\/dm\/(\d{1,12})\/?$/, (req, res) => res.redirect(302, `/?dm=${req.params[0]}`));
// A stream's replay once it ended (Network's go-live notices point here after live.stream.ended): the recording, else the channel.
app.get(/^\/replay\/(\d{1,12})\/?$/, require('./streaming/replay-link').handler);
// The Arena became The Rundown (2026-10-19): a fighter's page is the streamer's Rundown page; every other Arena page
// (drama stories, beefs, the ears) is gone, so it lands on the Rundown.
app.get(/^\/arena(?:\/.*)?$/, (req, res) => res.redirect(301, require('./rundown/routes').arenaRedirect(req.path)));

// ── WHIP Endpoint (WebRTC-HTTP Ingestion Protocol) ───────────
// OBS and other WHIP-compatible encoders send WebRTC media via HTTP POST.
// Body is raw SDP (application/sdp), auth via Bearer token.
// WHEP for agent streams: the viewer's offer in, an SDP answer out; a view ticket, not a cookie, authorises it.
app.options('/whep/agent/:id', whepHandler.handleWhepOptions);
app.options('/whep/agent/:id/:resourceId', whepHandler.handleWhepOptions);
app.post('/whep/agent/:id', express.text({ type: 'application/sdp', limit: '64kb' }), whepHandler.handleWhepPost);
app.patch('/whep/agent/:id/:resourceId', express.text({ type: 'application/trickle-ice-sdpfrag', limit: '16kb' }), whepHandler.handleWhepPatch);
app.delete('/whep/agent/:id/:resourceId', whepHandler.handleWhepDelete);
app.options('/whip/agent/:id', whipHandler.handleWhipOptions);
app.options('/whip/agent/:id/:resourceId', whipHandler.handleWhipOptions);
// An agent stream publishes with a wpt_ publish ticket, not a stream key; these paths are matched before the
// stream-key forms so `agent` is never read as a stream.
app.post('/whip/agent/:id', express.text({ type: 'application/sdp', limit: '64kb' }), whipHandler.handleAgentWhipPost);
app.patch('/whip/agent/:id/:resourceId', express.text({ type: 'application/trickle-ice-sdpfrag', limit: '16kb' }), whipHandler.handleAgentWhipPatch);
app.delete('/whip/agent/:id/:resourceId', whipHandler.handleAgentWhipDelete);
app.options('/whip/:streamId', whipHandler.handleWhipOptions);
app.options('/whip/:streamId/:resourceId', whipHandler.handleWhipOptions);
app.post('/whip/:streamId', express.text({ type: 'application/sdp', limit: '64kb' }), whipHandler.handleWhipPost);
app.patch('/whip/:streamId/:resourceId', express.text({ type: 'application/trickle-ice-sdpfrag', limit: '16kb' }), whipHandler.handleWhipPatch);
app.delete('/whip/:streamId/:resourceId', whipHandler.handleWhipDelete);

// ── Kiosk / new-tab page ─────────────────────────────────────
// Standalone one-pager (NOT the SPA) with live network data + all the domain links —
// meant to be set as a browser's default new-tab URL for on-stream promo. Served for
// both /kiosk and /kiosk.html so either URL works.
app.get(['/kiosk', '/kiosk.html'], (req, res) => {
    res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
    sendDocument(res, 'kiosk.html');
});

// Popout chat pretty URLs: /popout/global, /popout/:username (channel chat) and
// /popout/:username/:streamId (pinned stream, auto-follows the channel's live state).
// NOT /chat/… — the SPA's global chat page (voice channels et al) lives there.
// The legacy /popout-chat.html?mode=…&stream=… form keeps working (static file) and
// self-upgrades to the pretty URL client-side.
// /popout-chat/… works as an alias; with no username both prefixes mean global chat.
app.get(['/popout', '/popout/*', '/popout-chat', '/popout-chat/*'], (req, res) => {
    res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
    sendDocument(res, 'popout-chat.html');
});

// ── Ban screen ───────────────────────────────────────────────
// A banned account is sent here by the client the moment /api/auth/me answers 403 (see
// loadUser in public/js/app.js). The page is rendered with the banned user's name and the
// reason on record, so they see exactly why every time they open the site.
/**
 * The "Continue" button on the ban page: the site owner chose to let the banned person back in.
 * Lifts the account ban and every network ban attached to them, clears the sticky cookie.
 * Only the banned person lifts it (banContinueSubjectId), and it answers ok only when nothing bans this visitor after.
 */
function signBannedUid(id) {
    const mac = require('crypto').createHmac('sha256', String(config.jwt && config.jwt.secret || '')).update(`ban:${id}`).digest('base64url');
    return `${id}.${mac}`;
}
function verifyBannedUidCookie(value) {
    const m = /^(\d+)\.([A-Za-z0-9_-]+)$/.exec(String(value || ''));
    if (!m) return null;
    const expected = signBannedUid(Number(m[1])).split('.')[1];
    const a = Buffer.from(m[2]), b = Buffer.from(expected);
    return a.length === b.length && require('crypto').timingSafeEqual(a, b) ? Number(m[1]) : null;
}
// Both ban-page routes read the network ban and the signed-in user with the same time limit as every other request
// (readIpBan). The middleware lets /banned through on an unverified ban, so here an unknown ban or user answers "try
// again" (503): it never counts as "no ban", which let Continue clear the sticky cookie, and a stalled or failing
// database no longer holds the page.
/**
 * Whose ban Continue lifts: only the banned person's own, or nobody. The signed-in account when it is banned or the
 * network ban is in its name; otherwise the browser that was signed in as the banned account when it saw the ban page
 * (the signed ov_banned_uid cookie). A network ban alone does not say who is pressing, so it names nobody: a signed-out
 * banned person signs in first, and the page offers that.
 */
function banContinueSubjectId(user, ipBan, cookies) {
    if (user && (user.is_banned || (ipBan && ipBan.user_id != null && Number(ipBan.user_id) === Number(user.id)))) return user.id;
    return verifyBannedUidCookie(cookies && cookies.ov_banned_uid);
}
app.post('/banned/continue', async (req, res) => {
    const [user, ipBan] = await Promise.all([readBanPageUser(req), readIpBan(req.ip)]);
    if (user === BAN_UNKNOWN || ipBan === BAN_UNKNOWN) return refuseUnverifiedBan(req, res, { json: true });
    const subjectId = banContinueSubjectId(user, ipBan, req.cookies);
    const subject = subjectId ? await readWithinBanWait(() => db.getUserById(subjectId)) : null;
    // Whose ban it is could not be read: the cookies stay, so "Try again" lifts it (never "lifted" with nothing lifted).
    if (subject === BAN_UNKNOWN) return refuseUnverifiedBan(req, res, { json: true });
    const clearBanCookies = () => { res.clearCookie('ov_banned'); res.clearCookie('ov_banned_name'); res.clearCookie('ov_banned_uid'); };
    if (!subject) {
        // A ban on this network that is not this visitor's stays, and the page says so instead of "the ban is lifted".
        if (ipBan && !isBanExemptAdminUser(user)) return refuseStandingBan(res, { signIn: !user && ipBan.user_id != null });
        // Nothing to lift for this visitor (stray cookie) — just let them through.
        clearBanCookies();
        return res.json({ ok: true, name: null, lifted: 0 });
    }
    let lifted = [];
    try {
        lifted = await db.forgiveBan(subject.id);
        await require('./chat/chat-delivery').logModeration({ scope_type: 'site', target_user_id: subject.id, action_type: 'unban', details: { via: 'ban-page-continue', ip: req.ip, lifted: lifted.map(r => r.ip_address || 'account') } });
        console.log(`[Ban] ${subject.username} (id ${subject.id}) pressed Continue on the ban page from ${req.ip} — ${lifted.length} ban row(s) lifted`);
    } catch (e) {
        console.error('[Ban] continue failed:', e.message);
        return res.status(500).json({ ok: false, error: 'Could not lift the ban right now' });
    }
    clearBanCookies();
    const name = subject.display_name || subject.username;
    // Another ban on this network (someone else's, or the network's own) still stands: their account is free, the page
    // says the network is not.
    const after = await readIpBan(req.ip);
    if (after === BAN_UNKNOWN) return refuseUnverifiedBan(req, res, { json: true });
    if (after && !isBanExemptAdminUser(user)) return refuseStandingBan(res, { name, lifted: lifted.length });
    res.json({ ok: true, name, lifted: lifted.length });
});
/** Continue's answer when a network ban stays for this visitor: not ok, so the page never plays "the ban is lifted". */
function refuseStandingBan(res, { signIn = false, name = null, lifted = 0 } = {}) {
    const error = signIn ? 'Sign in first. Continue lifts only your own ban.'
        : name ? 'Your ban is lifted, but this network stays blocked. Only OpenVibe.Live staff can lift that.'
            : 'This network stays blocked. Only OpenVibe.Live staff can lift that.';
    res.status(403).set('Cache-Control', 'no-store');
    return res.json({ ok: false, stays: true, signIn, name, lifted, error });
}

app.get('/banned', async (req, res) => {
    const [user, ipBan] = await Promise.all([readBanPageUser(req), readIpBan(req.ip)]);
    if (user === BAN_UNKNOWN || ipBan === BAN_UNKNOWN) return refuseUnverifiedBan(req, res);
    if (user && !user.is_banned && (!ipBan || isBanExemptAdminUser(user))) { res.clearCookie('ov_banned'); res.clearCookie('ov_banned_name'); return res.redirect('/'); }
    // Make the ban stick to this browser: from now on every visit — signed in or not — lands here.
    const isSecure = String(config.baseUrl || '').startsWith('https');
    const tenYears = 10 * 365 * 24 * 3600 * 1000;
    if (user && user.is_banned) {
        res.cookie('ov_banned', '1', { httpOnly: true, maxAge: tenYears, sameSite: 'Lax', secure: isSecure });
        res.cookie('ov_banned_name', String(user.display_name || user.username).slice(0, 60), { httpOnly: true, maxAge: tenYears, sameSite: 'Lax', secure: isSecure });
        res.cookie('ov_banned_uid', signBannedUid(user.id), { httpOnly: true, maxAge: tenYears, sameSite: 'Lax', secure: isSecure });
    }
    const name = (user && user.is_banned) ? (user.display_name || user.username)
        : (req.cookies && req.cookies.ov_banned_name ? String(req.cookies.ov_banned_name) : await banNameFor(ipBan));
    const reason = (user && user.is_banned && user.ban_reason) || (ipBan && ipBan.reason) || DEFAULT_BAN_REASON;
    renderBannedPage(req, res, { name, reason });
});

// ── SPA Fallback ─────────────────────────────────────────────
// Every page gets the SPA shell, but a path that names nothing (unknown route, channel, VOD, clip,
// paste or stream, or a private item this visitor may not see) gets it with a 404 status, so
// search engines and monitors see a real 404; the client renders its not-found view either way.
// API paths still get the JSON 404. See server/web/page-status.js for the page list.
// The shell comes from server/seo/pages.js shellHtml: a 404 is noindex with no canonical (the shell's
// own head describes the home page), and no other page claims the home page as its canonical.
let _shellHtml = null;
try { _shellHtml = require('./seo').shellHtml; } catch { _shellHtml = null; }
const sendShell = require('./web/shell').createSendShell({ shellHtml: _shellHtml, sendDocument, assets });
app.get('*', require('./web/page-status').spaFallback((res, urlPath) => sendShell(res, urlPath)));

// ── Global Error Handler ─────────────────────────────────────
app.use((err, req, res, _next) => {
    // Multer file-filter / size-limit errors → 400
    if (err.name === 'MulterError' || (err.message && err.message.includes('file'))) {
        return res.status(400).json({ error: err.message || 'File upload error' });
    }
    console.error('[Server] Unhandled route error:', err.message || err);
    if (!res.headersSent) res.status(500).json({ error: 'Internal server error' });
});

// ── WebSocket Upgrade Handler ────────────────────────────────
const wsPaths = require('./net/ws-paths');
function refuseDrainingBroadcastUpgrade(socket) {
    const response = 'HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\nRetry-After: 1\r\nContent-Length: 0\r\n\r\n';
    let done = false;
    const finish = () => { if (done) return; done = true; try { socket.destroy(); } catch { /* gone */ } };
    try {
        if (typeof socket.end === 'function') socket.end(response, finish);
        else if (typeof socket.write === 'function') socket.write(response, finish);
        else finish();
        if (typeof socket.once === 'function') socket.once('error', finish);
        if (typeof socket.setTimeout === 'function') socket.setTimeout(1000, finish);
    } catch { finish(); }
}
server.on('upgrade', async (req, socket, head) => {
    // A restore-drill instance has no WebSocket servers: chat, broadcast, calls and controls are live
    // traffic, and a drill only answers reads.
    if (drill.enabled) return drill.refuseUpgrade(socket);
    const url = req.url || '';
    const broadcastPath = url.startsWith('/ws/broadcast');
    // A deploy drain refuses a reconnecting studio before any lookup; an upgrade already in the ban check is checked
    // again after it, so the draining process never admits a new broadcaster.
    if (broadcastPath && (_shuttingDown || (broadcastServer.isDraining && broadcastServer.isDraining()))) {
        return refuseDrainingBroadcastUpgrade(socket);
    }
    // A path no server here answers (a retired one says where it went): a plain HTTP answer, before any lookup.
    const target = wsPaths.classify(url);
    if (target !== 'served') return wsPaths.refuse(socket, target);
    const origin = normalizeOrigin(req.headers.origin);

    if (origin && !allowedOrigins.has(origin)) {
        console.warn(`[Server] WebSocket upgrade rejected — origin "${origin}" not in allowed origins [${[...allowedOrigins].join(', ')}]`);
        socket.destroy();
        return;
    }

    // Block banned IPs from WebSocket connections
    try {
        const wsIp = chatDelivery.getClientIp(req);
        if (await db.isIpBanned(wsIp, null)) {
            // Admins pass network bans (shared home network) — see isBanExemptAdmin.
            let exempt = false;
            try { const { extractWsToken, authenticateWs } = require('./auth/auth'); exempt = isBanExemptAdminUser(await authenticateWs(extractWsToken(req))); } catch { exempt = false; }
            if (!exempt) { socket.destroy(); return; }
        }
    } catch (e) { /* non-critical — allow through on DB error */ }

    // /ws/chat is OpenVibe.Chat's (nginx routes it to 127.0.0.1:4400); Live mounts no chat server.
    if (broadcastPath && (_shuttingDown || (broadcastServer.isDraining && broadcastServer.isDraining()))) {
        return refuseDrainingBroadcastUpgrade(socket);
    }
    if (broadcastPath) {
        broadcastServer.handleUpgrade(req, socket, head);
    } else if (url.startsWith('/ws/robotstreamer-publish')) {
        robotStreamerService.handleUpgrade(req, socket, head);
    }
});

// ── Initialize & Start ──────────────────────────────────────
async function start() {
    console.log('');
    console.log('  ╔══════════════════════════════════════════╗');
    console.log('  ║        OpenVibe.Live  v1.0.0             ║');
    console.log('  ║   Open Live Streaming, Community Run ▶((( • )))  ║');
    console.log('  ╚══════════════════════════════════════════╝');
    console.log('');

    if (drill.enabled) return await startDrill();

    await config.refreshRegistry();
    allowedOrigins = getAllowedOrigins();
    console.log('[Server] Effective BASE_URL:', config.baseUrl);
    console.log('[Server] Effective OV_NETWORK_URL:', config.openvibeToolsUrl);
    console.log('[Server] Allowed CORS/WebSocket origins:', [...allowedOrigins].join(', '));

    // 1. Initialize database: migrations as the owner, then the pool (server/db/database.js; the schema is migrations/).
    await db.initDb();
    // D11: load the configuration journal, reseal old plaintext under the KEK, then blank the legacy secret
    // copies it holds. Without a KEK the store reports sealed:false and nothing is blanked.
    await require('./admin/site-config').init();
    await analyticsStore.ready();
    console.log('[Server] Database ready');
    await restoreRum();   // the real-user reservoirs, now that the database is open
    // Request telemetry (openvibe-sdk/service, plan T1): one aggregated sample per route template, method and status
    // class each minute, stored in telemetry_samples; rows older than 14 days go daily. A drill never gets here.
    telemetry.init({ service: 'live', sink: createPgTelemetrySink({ db: db.getDb(), log: console }), skipPrefixes: ['/shared'], intervalMs: 60_000 });
    telemetryRetention = startTelemetryRetention({ db: db.getDb(), log: console, olderThanDays: 14 });

    // Seed/refresh built-in themes on every start (upserts by slug, so re-tuned
    // palettes always take effect; IDs stay stable).
    try {
        await require('./themes/theme-service').seedBuiltinThemes();
        console.log('[Themes] Built-in themes seeded/refreshed');
    } catch (err) {
        console.warn('[Themes] Seed error:', err.message);
    }

    // Owner bootstrap is subject-only (db.bootRecovery); never create an admin from a handle.
    // 3. Initialize chat server
    await chatDelivery.init();

    // 3b. Initialize breaking news service
    const newsService = require('./news/news-service');
    newsService.setChatServer(chatDelivery);
    newsService.start();

    // 4. Initialize the broadcast server
    broadcastServer.init(server);

    // Group calls and voice channels are OpenVibe.Chat's (/ws/call is routed there by nginx).

    for (const stream of await db.getLiveStreams()) {
        robotStreamerService.startForStream(stream).catch((err) => {
            console.warn(`[RS] Restore failed for stream ${stream.id}:`, err.message);
        });
        chatRelayService.startForStream(stream).catch((err) => {
            console.warn(`[ChatRelay] Restore failed for stream ${stream.id}:`, err.message);
        });
        try { require('./integrations/ai-chatbot-service').startForStream(stream); } catch (err) { console.warn(`[AI-Bots] Restore failed for stream ${stream.id}:`, err.message); }
    }
    // RobotStreamer robots whose passthrough ended in the last 24 hours and were not seen offline there are looked at
    // again: a restart in between lost their timer (rs-signoff.js).
    require('./integrations/rs-signoff').resume().catch((err) => console.warn('[RS Sign-off] resume failed:', err.message));

    // 4e. Refresh heartbeats for streams surviving a server restart
    // After a deploy/restart, is_live=1 streams have stale heartbeats from before
    // the server went down. Without this, the stale-stream cleanup (every 60s) would
    // kill them before the broadcaster's client can reconnect and resume heartbeating.
    // This gives broadcasters a fresh 5-minute window to reconnect.
    const survivingStreams = await db.all('SELECT id FROM streams WHERE is_live = 1');
    if (survivingStreams.length > 0) {
        await db.run('UPDATE streams SET last_heartbeat = ov_now() WHERE is_live = 1');
        console.log(`[Server] Refreshed heartbeats for ${survivingStreams.length} surviving stream(s) — broadcasters have 5 min to reconnect`);
    }

    // 5. Initialize WebRTC SFU (may fail if mediasoup not installed)
    try {
        await webrtcSFU.init();
    } catch (err) {
        console.warn('[Server] WebRTC SFU not available:', err.message);
    }

    // 5b. Resume enabled restreams for streams that survived the restart.
    // WHIP/RTMP broadcasters have no browser session to re-start them manually.
    for (const stream of await db.getLiveStreams()) {
        // OpenRestream restreams its own sessions; Live must not start a second push for them.
        if (await require('./openre/mirror').ownsStream(stream.id)) continue;
        restreamManager.resumeForStream(stream.id, stream.user_id, {
            protocol: stream.protocol,
            streamKey: stream.managed_stream_key,
        }).catch((err) => {
            console.warn(`[Restream] Boot resume failed for stream ${stream.id}:`, err.message);
        });
    }

    // 6. Start RTMP server (may fail if node-media-server not installed)
    try {
        // node-media-server registers process.on('uncaughtException') that calls process.exit()
        // We need to remove it so port conflicts don't crash the main HTTP server
        const listenersBefore = process.listeners('uncaughtException').slice();
        rtmpServer.start();
        const listenersAfter = process.listeners('uncaughtException');
        for (const fn of listenersAfter) {
            if (!listenersBefore.includes(fn)) {
                process.removeListener('uncaughtException', fn);
            }
        }
    } catch (err) {
        console.warn('[Server] RTMP server not available:', err.message);
    }

    // 6b. Hook RTMP events for auto-start/stop restreams
    rtmpServer.on('publish', ({ streamId, userId, streamKey }) => {
        restreamManager.autoStartForStream(streamId, userId, { protocol: 'rtmp', streamKey }).catch(err => {
            console.warn(`[Restream] RTMP auto-start error for stream ${streamId}:`, err.message);
        });
    });
    rtmpServer.on('unpublish', ({ streamId }) => {
        restreamManager.stopAllForStream(streamId);
        // OBS stopped: the RS chat mirror/passthrough, chat relays and AI bots end with the ingest.
        try { robotStreamerService.stopForStream(streamId); } catch (err) { console.warn('[RS] stop on unpublish failed:', err.message); }
        try { chatRelayService.stopForStream(streamId); } catch { /* non-critical */ }
        try { require('./integrations/ai-chatbot-service').stopForStream(streamId); } catch { /* non-critical */ }
    });

    // 6c. Hook WebRTC SFU events for auto-start restreams
    // When a broadcaster produces into the SFU (triggered by restream request),
    // the first video producer signals that media is available for restreaming.
    webrtcSFU.on('producer-added', async ({ roomId, kind }) => {
        if (kind !== 'video') return; // Only trigger on video producer
        const match = roomId.match(/^stream-(\d+)$/);
        if (!match) return;
        const streamId = parseInt(match[1]);
        const stream = await db.getStreamById(streamId);
        if (!stream?.is_live || stream.protocol !== 'webrtc') return;
        restreamManager.autoStartForStream(streamId, stream.user_id, { protocol: 'webrtc' }).catch(err => {
            console.warn(`[Restream] WebRTC auto-start error for stream ${streamId}:`, err.message);
        });
    });

    // 6d. Hook broadcaster connection for WebRTC restream resume
    // When a broadcaster connects (or reconnects after server restart), resume ALL enabled
    // restreams — not just auto_start ones. If the stream is live, all restreams should run.
    broadcastServer.on('broadcaster-connected', async ({ streamId, userId }) => {
        const stream = await db.getStreamById(streamId);
        if (!stream?.is_live || stream.protocol !== 'webrtc') return;
        restreamManager.resumeForStream(streamId, userId, { protocol: 'webrtc' }).catch(err => {
            console.warn(`[Restream] Broadcaster-connect resume error for stream ${streamId}:`, err.message);
        });
    });

    // 6e. Start periodic viewer count polling for restream destinations
    restreamManager.startViewerCountPolling();

    // 6g. OpenRestream mirror reconcile (only runs when OPENRE_URL is set; idle with nothing mirrored).
    try { require('./openre/mirror').start(); } catch (e) { console.warn('[OpenRestream] mirror reconcile not started:', e.message); }

    // 6f. VOD storage/offload is owned by OpenVibe.Media now — nothing to start here.

    // 6h. Test accounts (Network users.is_test): mark the local users the public people surfaces must leave out.
    // The first refresh is awaited before the listener opens, so the first public page already filters; a failure
    // keeps the last good flags and the hourly timer still runs.
    try {
        const testAccounts = require('./auth/test-accounts');
        await testAccounts.refresh().catch((err) => console.warn('[Test accounts] refresh failed:', err.message));
        testAccounts.start({ refreshNow: false });
    } catch (err) { console.warn('[Test accounts] not started:', err.message); }

    // 7. Start HTTP server.
    //
    // Zero-downtime restarts: when systemd owns the listening socket (a .socket unit with
    // Accept=no) it hands it to us as file descriptor 3. Connections that arrive while we are
    // restarting then wait in the kernel's accept queue instead of being refused, so a deploy
    // costs a handful of slow requests rather than a wall of 502s for everyone mid-page.
    // Without the socket unit this is a normal listen on the configured port, so the code is
    // identical to run by hand, in dev, or on a box that has not been switched over.
    const socketActivated = process.env.LISTEN_FDS === '1' && Number(process.env.LISTEN_PID) === process.pid;
    if (socketActivated) console.log('[Server] socket-activated: listening on the socket systemd handed us (fd 3)');
    server.listen(socketActivated ? { fd: 3 } : { port: config.port, host: config.listenHost }, async () => {
        console.log('');
        console.log(`[Server] HTTP server:  http://${config.host}:${config.port}`);
        console.log(`[Server] WebSocket:    ws://${config.host}:${config.port}/ws/broadcast`);
        console.log(`[Server] Environment:  ${config.nodeEnv}`);
        console.log(`[Server] BASE_URL:     ${config.baseUrl}`);
        console.log(`[Server] WHIP_PUBLIC_URL: ${config.whip?.publicUrl}`);
        console.log(`[Server] WHIP_PUBLIC_URL_ENABLED: ${config.whip?.enabled}`);
        console.log(`[Server] WEBRTC_PUBLIC_URL: ${config.webrtc?.publicUrl}`);
        console.log(`[Server] MEDIASOUP_ANNOUNCED_IP: ${config.mediasoup?.announcedIp}`);
        console.log(`[Server] CORS origins: ${[...allowedOrigins].join(', ')}`);
        if (config.whip?.publicUrl && !config.whip?.enabled) {
            console.warn('[Server] NOTE: WHIP_PUBLIC_URL is configured but disabled. OpenVibe.Live will fall back to WEBRTC_PUBLIC_URL for client WHIP endpoints.');
        }
        if (config.turn?.url) {
            console.log(`[Server] TURN server:  ${config.turn.url}`);
        } else {
            console.log(`[Server] TURN server:  not configured (STUN-only — some viewers may fail to connect)`);
        }
        if (config.nodeEnv === 'production' && config.whip?.publicUrl?.startsWith('http://')) {
            console.warn('[Server] WARNING: WHIP_PUBLIC_URL is using http:// in production. WHIP/WebRTC should use TLS so OBS can connect securely.');
        }
        if (config.rtmp?.host && config.whip?.publicUrl) {
            try {
                const rtmpHost = new URL(`https://${config.rtmp.host}`).hostname;
                const whipHost = new URL(config.whip.publicUrl).hostname;
                if (rtmpHost === whipHost) {
                    console.warn('[Server] WARNING: RTMP_HOST and WHIP_PUBLIC_URL host are identical. This may route WHIP/WebRTC traffic to the RTMP hostname and cause TLS/certificate mismatch errors. Use a dedicated WebRTC/WHIP host.');
                }
            } catch (e) {
                // ignore malformed host
            }
        }
        // No check of MEDIASOUP_ANNOUNCED_IP against the WHIP host: ICE candidates carry the announced
        // IP whatever host the signaling reached, and whip.openvibe.live is behind Cloudflare.
        if (config.nodeEnv === 'production' && config.mediasoup?.announcedIp && ['127.0.0.1', 'localhost', '::1'].includes(config.mediasoup.announcedIp)) {
            console.warn('[Server] WARNING: Mediasoup announcedIp is configured as a local address. External WebRTC clients may be unable to connect. Set MEDIASOUP_ANNOUNCED_IP to your public WHIP/WebRTC hostname.');
        }
        console.log('');
        // Flip readiness only once everything the request paths depend on is up. /api/ready
        // returns 503 before this line, which is what makes a deploy health gate meaningful.
        _bootComplete = true;
        console.log('[Server] Ready. Good vibes only. ▶');
        // Network's JWKS, when there is no key file: loaded now and kept fresh (a key file needs nothing).
        require('./auth/auth').startNetworkKeys();
        console.log('');

        // AI stream-memory job (no-op until enabled in openvibe.network/admin → AI).
        try { require('./ai/stream-memory-job').start(); } catch (e) { console.warn('[AI] memory job not started:', e.message); }
        try { (() => { try { const d = require('./ai/transcribe').describe(); console.log(`[AI] speech-to-text ${d.available ? 'available' : 'UNAVAILABLE'} — English via ${d.engineEn}${d.parakeet ? ` (${d.parakeet})` : ''}; whisper bin=${d.bin} model=${d.model}${d.modelExists ? '' : ' (MISSING)'} live=${d.modelLive}${d.modelLiveExists ? '' : ' (MISSING)'} vad=${d.vadModel || 'off'} threads=${d.threads}`); } catch (e) { console.warn('[AI] whisper probe failed:', e.message); } })();
    require('./ai/backfill-job').start(); } catch (e) { console.warn('[AI] backfill job not started:', e.message); }
    // AI viewers activity log: keep a week.
    setInterval(async () => { try { const n = await db.pruneAiViewerLog(7); if (n) console.log(`[AI-Viewers] pruned ${n} log row(s)`); } catch { /* */ } }, 6 * 3600 * 1000);
        try { require('./ai/streamer-overview-job').start(); } catch (e) { console.warn('[AI] streamer-overview job not started:', e.message); }
        try { require('./ai/slogan-job').start(); } catch (e) { console.warn('[AI] slogan job not started:', e.message); }
        try { require('./ai/ai-moments-job').start(); } catch (e) { console.warn('[AI] moments job not started:', e.message); }
        try { require('./ai/auto-clip-job').start(); } catch (e) { console.warn('[AI] auto-clip job not started:', e.message); }
        try { require('./ai/clip-title').start(); } catch (e) { console.warn('[AI] clip-title job not started:', e.message); }
        try { require('./rundown/vod-title').start(); } catch (e) { console.warn('[Rundown] recording-title job not started:', e.message); }
        // A stream recorded in parts is one video on Media (streaming/recordings.js): synced, closed, backfilled.
        try { require('./streaming/recordings').start(); } catch (e) { console.warn('[Recordings] sweep not started:', e.message); }
        // Retry resumed-part quiet cards Chat has not acknowledged yet (streaming/live-events.js).
        try { require('./streaming/live-events').start(); } catch (e) { console.warn('[LiveEvents] resume retry job not started:', e.message); }
        // When each picture-in-picture was on screen, so a VOD draws it again (streaming/pip-history.js).
        try { require('./streaming/pip-history').start(); } catch (e) { console.warn('[PiP history] not started:', e.message); }
        // The Rundown's desk replaced the Arena's jobs (the drama desk, the beef listener and judges, 2026-10-19).
        try { require('./rundown/desk').start(); } catch (e) { console.warn('[Rundown] desk not started:', e.message); }
        // The Rundown's Today card: one AI-written card a day, rewritten at most every 30 minutes while new takes arrive.
        try { require('./rundown/today').start(); } catch (e) { console.warn('[Rundown] Today card job not started:', e.message); }
        // The Rundown's episode pictures: one editorial illustration per episode, due-based and capped (server/rundown/pictures.js).
        try { require('./rundown/pictures').start(); } catch (e) { console.warn('[Rundown] picture job not started:', e.message); }
        try { require('./bench-stream/service').startJobs(); } catch (e) { console.warn('[BenchStream] poll job not started:', e.message); }
        // Every RobotStreamer chat message, any robot, logged where it was sent (Chat's relay_log; integrations/rs-chat-log.js).
        try { require('./integrations/rs-chat-log').start(); } catch (e) { console.warn('[RS log] not started:', e.message); }
        // An agent stream whose publish ticket expired with no renewal ends; expired tickets and sharing deliveries
        // are pruned on the same minute (server/agent-streams/sweep.js).
        try { require('./agent-streams/sweep').start(); } catch (e) { console.warn('[AgentStream] sweep not started:', e.message); }
        try { require('./recap/recap').start(); } catch (e) { console.warn('[Recap] job not started:', e.message); }
        // Continuous audio → stream_timeline_events. Gated behind ai_timeline_enabled
        // (default off), so starting it is a no-op until switched on in admin.
        try { require('./ai/timeline-job').start(); } catch (e) { console.warn('[AI] timeline job not started:', e.message); }
        // Heal server-side recordings for live streams (resume after restart / Media restart)
        // so clipping always has a source. First pass delayed to let broadcasters reconnect.
        // VOD health scanning, disk guardianship and storage tiering moved to OpenVibe.Media.
        try {
            setTimeout(() => { try { recorder.reconcileLiveRecordings(); } catch (e) { console.warn('[VOD] reconcile:', e.message); } }, 20000);
            setInterval(() => { try { recorder.reconcileLiveRecordings(); } catch (e) { console.warn('[VOD] reconcile:', e.message); } }, 45000);
            // A recording Media stopped (a Media restart) resumes within 15 s instead of after its orphan sweep (~4 min).
            setInterval(() => { recorder.checkActiveRecordings().catch((e) => console.warn('[VOD] recording check:', e.message)); }, 15000);
            console.log('[VOD] Recording reconciler started (ingest via OpenVibe.Media)');
        } catch (e) { console.warn('[VOD] recording reconciler not started:', e.message); }
        // Announce newly-created clips in the source channel's chat. Scheduling comes
        // from the OpenVibe.Media clip.ready webhook; the sweeper fires the message.
        try { require('./media-proxy/clip-notify').startClipNotifySweeper(); } catch (e) { console.warn('[ClipNotify] not started:', e.message); }
        try { require('./media-proxy/asset-sync').start(); } catch (e) { console.warn('[AssetSync] not started:', e.message); }
        // Feed connected streamers' viewer counts into PowerChat overlays (platform mode).
        try { require('./integrations/powerchat-platform').startViewerCountSweeper(); } catch (e) { console.warn('[PowerChat] viewer sweeper not started:', e.message); }
        // Batched channel-point earns → PowerChat leaderboard feed.
        try { require('./integrations/powerchat-platform').startCurrencyEarnFlusher(); } catch (e) { console.warn('[PowerChat] earn flusher not started:', e.message); }
        // Read /chat/history back so a 202-accepted relay that moderation dropped is visible.
        try { require('./integrations/powerchat-platform').startChatVerifier(); } catch (e) { console.warn('[PowerChat] chat verifier not started:', e.message); }
        // 5-minute live-viewer samples → the home hero's 24h sparkline.
        try { await require('./home/routes').startViewerSampler(); } catch (e) { console.warn('[Home] viewer sampler not started:', e.message); }
        try { require('./home/star-job').start(); } catch (e) { console.warn('[Home] star picker not started:', e.message); }
        // PowerChat: prune the webhook-dedupe log daily so it can't grow unbounded.
        try {
            const _pcClean = async () => { try { await db.cleanupPowerchatDeliveries(3); } catch { /* */ } };
            setTimeout(_pcClean, 120000);
            const _pcT = setInterval(_pcClean, 24 * 60 * 60 * 1000); if (_pcT.unref) _pcT.unref();
        } catch { /* */ }

        // Deploy notice in chat: only commits not announced before, folded into one rolling message
        // (server/chat/deploy-notice.js). A restart with no new code says nothing.
        require('./chat/deploy-notice').announce({ db }).catch((err) => console.warn('[Deploy notice] failed:', err.message));
    });

    // 8. Start stale stream heartbeat cleanup (every 60 seconds)
    let heartbeatCleanupRunning = false;
    // Browser and WHIP streams with no media for 30 minutes end (server/streaming/dead-air.js).
    const deadAir = require('./streaming/dead-air').createDeadAir({ limitMs: Math.max(5, Number(process.env.LIVE_DEAD_AIR_MINUTES) || 30) * 60 * 1000 });
    /** Everything a stream that is gone needs: ended, its recording finalized, its bridges, restreams and room closed. */
    async function endGoneStream(stream, reason) {
        // A WHIP client can stay connected while sending nothing: close its session first, so the stream ends with
        // this reason and nothing keeps it alive.
        try { await require('./streaming/whip-handler').endSessionsForStream(stream.id, reason); } catch (e) { console.warn(`[WHIP] closing stream ${stream.id}'s sessions failed:`, e.message); }
        await db.endStream(stream.id, reason);
        try { await db.computeAndCacheStreamAnalytics(stream.id); } catch {}
        // Auto-finalize any active VOD recording for this stream (via OpenVibe.Media)
        if (!recorder.isFinalizingStream(stream.id)) {
            recorder.finalizeStream(stream.id).catch(err => {
                console.warn(`[VOD] Auto-finalize failed for stale stream ${stream.id}:`, err.message);
            });
        }
        // Stop RS chat bridge for this stream (prevents zombie bridges)
        robotStreamerService.stopForStream(stream.id);
        // Stop chat relay bridges for this stream
        chatRelayService.stopForStream(stream.id);
        // Stop AI chatbots for this stream
        try { require('./integrations/ai-chatbot-service').stopForStream(stream.id); } catch { /* non-critical */ }
        // Stop any active restreams for this stream
        restreamManager.stopAllForStream(stream.id);
        // Close signaling room and notify viewers
        broadcastServer.endStream(stream.id);
        const user = await db.getUserById(stream.user_id);
        if (stream.protocol === 'jsmpeg' && user) {
            jsmpegRelay.destroyChannel(user.stream_key);
        } else if (stream.protocol === 'webrtc') {
            webrtcSFU.closeRoom(`stream-${stream.id}`);
        }
    }
    const maintenanceInterval = setInterval(async () => {
        if (heartbeatCleanupRunning) return;
        heartbeatCleanupRunning = true;
        try {
            const staleStreams = await db.all(
                `SELECT id, user_id, protocol FROM streams
                 WHERE is_live = 1
                 AND (
                     (last_heartbeat IS NOT NULL AND last_heartbeat < datetime('now', '-5 minutes'))
                     OR (last_heartbeat IS NULL AND started_at < datetime('now', '-6 minutes'))
                 )`
            );
            for (const stream of staleStreams) {
                if (await hasActiveLiveFeed(stream)) {
                    console.log(`[Heartbeat] Skipping stale cleanup for stream ${stream.id} because active ingest feed exists (${stream.protocol})`);
                    continue;
                }
                console.log(`[Heartbeat] Ending stale stream ${stream.id} (no heartbeat for 5+ minutes)`);
                await endGoneStream(stream, 'heartbeat_lost');
            }

            // Dead air (server/streaming/dead-air.js): a browser or WHIP stream whose page heartbeats while its
            // producers receive nothing ends like a stale stream, and the streamer is told why.
            const browserLive = await db.all(`SELECT id, user_id, protocol FROM streams WHERE is_live = 1 AND protocol IN ('webrtc', 'browser', 'screen')`);
            deadAir.keep(new Set(browserLive.map((x) => x.id)));
            for (const stream of browserLive) {
                // A WebRTC session OpenRestream holds (a robot's camera, Live #1114) never reaches this SFU: it has no
                // producer bytes here at all, and was ended as dead air after a few minutes (11-30, the owner's robot, twice).
                // OpenRestream ends a publisher that goes silent itself (its media watchdog), and the mirror ends the row.
                if (await require('./openre/mirror').hasLiveSession(stream.id)) continue;
                if (!deadAir.observe(stream.id, await webrtcSFU.producerBytes(`stream-${stream.id}`))) continue;
                console.log(`[Heartbeat] Ending stream ${stream.id}: no video or audio for ${Math.round(deadAir.limitMs / 60000)} minutes (dead air)`);
                await endGoneStream(stream, 'dead_air');
                require('./utils/notify').pushNotification({
                    user_id: stream.user_id, type: 'STREAM_SUMMARY', category: 'stream', title: 'Your stream was ended',
                    message: `No video or audio reached OpenVibe for ${Math.round(deadAir.limitMs / 60000)} minutes, so your stream was ended and its recording saved. Go live again whenever you are ready.`,
                    url: 'https://openvibe.live/broadcast',
                });
            }

            // Also finalize recordings whose stream already ended (finalize was never called)
            try {
                for (const [sid] of recorder.activeRecordings) {
                    const s = await db.getStreamById(sid);
                    if (s && s.is_live) continue;
                    if (recorder.isFinalizingStream(sid)) continue;
                    console.log(`[VOD] Finalizing orphaned recording for ended stream ${sid}`);
                    recorder.finalizeStream(sid).catch(() => {});
                }
            } catch (err) {
                console.warn('[VOD] Orphan cleanup error:', err.message);
            }

            // Also clean up old live-stream thumbnails (>1 hour)
            liveThumbs.cleanupOldThumbnails();
            // And the DVR hover pictures kept from them (per-part caps and
            // post-stream retention live in live-dvr-frames.js; off in drills).
            require('./streaming/live-dvr-frames').sweep().catch((e) => console.warn('[DVR frames] sweep:', e.message));

            // Live pictures are their own 5 s timer below (server/streaming/live-thumb-cadence.js): a first
            // picture within 15 s of go-live and a fresh one about every 30 s while someone is watching. This
            // one-minute maintenance pass used to grab every 2 minutes for every live stream, watched or not.
        } catch (err) {
            console.error('[Heartbeat] Cleanup error:', err.message);
        } finally {
            heartbeatCleanupRunning = false;
        }
    }, 60000);
    if (typeof maintenanceInterval.unref === 'function') maintenanceInterval.unref();

    // 8a2. Live pictures (plan 355): a first frame within 15 s of going live and a fresh one about every 30 s while
    // someone watches the stream's page or home. One ffmpeg grab per stream per interval; skipped when unwatched.
    const livePictureInterval = setInterval(() => {
        require('./streaming/live-thumb-cadence').tick()
            .catch((err) => console.warn('[Thumbnails] live picture tick:', err.message));
    }, require('./streaming/live-thumb-cadence').TICK_MS);
    if (typeof livePictureInterval.unref === 'function') livePictureInterval.unref();

    // 8b. Canonical identity: report every Live<->Network link to Network's identity_legacy_map
    // (roadmap Wave 1). Idempotent on Network's side; daily, first run a few minutes after boot.
    // Then fill in the subject of every linked account no token has told Live about yet.
    require('./utils/jobs').every('identity-legacy-sync', 24 * 60 * 60 * 1000, async () => {
        const sync = require('./auth/identity-sync');
        await sync.syncLegacyMap();
        return sync.backfillSubjects();
    },
        { initialDelayMs: 3 * 60 * 1000, jitterMs: 60 * 1000 });

    // Who said no to AI training, read once for everybody right after a start (server/auth/ai-training.js warm).
    require('./utils/jobs').every('ai-training-warm', 6 * 60 * 60 * 1000, () => require('./auth/ai-training').warm(), { initialDelayMs: 500, jitterMs: 0 });

    // 8b2. Raw analytics retention (ADR-021): events older than 30 days go, bot events older than 7, in bounded
    // batches; hourly/daily rollups stay. Nightly, first run a few minutes after boot.
    require('./utils/jobs').every('analytics-prune', 24 * 60 * 60 * 1000, async () => {
        const out = await analyticsStore.prune();
        const deleted = out.deleted || out.removed;
        if (deleted) console.log(`[Analytics] pruned ${deleted} raw events older than ${out.cutoff}`);
        if (out.bots && out.bots.removed) console.log(`[Analytics] pruned ${out.bots.removed} bot events older than ${out.bots.cutoff} (kept in the rollups)`);
    }, { initialDelayMs: 5 * 60 * 1000, jitterMs: 60 * 1000 });

    // 8b2a. Sandbox worker history (agent streams S6): authorization records past 30 days, and registry rows
    // nobody has checked in on for as long, expire on this clock, not on a heartbeat that may never come. Hourly.
    require('./utils/jobs').every('agent-sandbox-history-prune', 60 * 60 * 1000, async () => {
        const out = await require('./agent-streams/sandbox').pruneHistory();
        if (out.records || out.workers) console.log(`[AgentStream] expired ${out.records} sandbox check-in record(s) and ${out.workers} idle worker(s)`);
    }, { initialDelayMs: 6 * 60 * 1000, jitterMs: 60 * 1000 });

    // 8b2b. The first stream's follow-up (server/streaming/first-stream-followup.js): one notification after someone's
    // first stream ends, with the recording and their channel address. Every 5 minutes.
    require('./utils/jobs').every('first-stream-followup', 5 * 60 * 1000, async () => {
        const out = await require('./streaming/first-stream-followup').run();
        if (out.sent) console.log(`[FirstStream] ${out.sent} first-stream follow-up(s) sent`);
    }, { initialDelayMs: 4 * 60 * 1000, jitterMs: 30 * 1000 });

    // 8b3. Media requests whose OpenCoins charge never got an answer: charged again with the same
    // key (a replay if it landed) and refunded, so no viewer pays for a request that failed.
    require('./utils/jobs').every('media-charge-reconcile', 5 * 60 * 1000, () => require('./media/media-queue').reconcileCharges(),
        { initialDelayMs: 2 * 60 * 1000, jitterMs: 30 * 1000 });

    // 8c. Durable events (roadmap Wave 3): stream lifecycle goes to OpenVibe.Events through the
    // transactional outbox (server/events/stream-events.js). Off unless EVENTS_URL is set.
    try { require('./events/stream-events').init(); } catch (err) { console.warn('[Events] not started:', err.message); }
    // Channels in OpenVibe.Search (WS-O task 10): live.index_document.* through the same outbox.
    try { require('./events/search-documents').init(); } catch (err) { console.warn('[Search] channel documents not started:', err.message); }
    try { require('./events/search-media-documents').init(); } catch (err) { console.warn('[Search] VOD and clip documents not started:', err.message); }

    // 8d. User modules on Network (Contracts 0.41.0): live.profile and live.stats, written when they
    // change (server/auth/module-summaries.js). Off without OV_OAUTH_CLIENT_SECRET.
    try { require('./auth/module-summaries').init(); } catch (err) { console.warn('[Modules] summaries not started:', err.message); }
    // Live now elsewhere (server/live-now): pushed as live.live_now.changed only with LIVE_NOW_EVENTS=1 (off by default).
    try { require('./live-now').init(); } catch (err) { console.warn('[LiveNow] not started:', err.message); }
    // Auto title (12-11, server/streaming/auto-title.js): a slot with it on gets its live title kept current every minute's check.
    try { require('./streaming/auto-title').init(); } catch (err) { console.warn('[AutoTitle] not started:', err.message); }
    // Founders (12-07): the first 100 streamers keep 100 % for a year; Billing holds the seats (server/monetization/founders.js).
    try { require('./monetization/founders').init(); } catch (err) { console.warn('[Founders] not started:', err.message); }

    // 9. Periodic registry refresh — re-syncs config with openvibe.network every 5 minutes.
    // This is a safety net: if the startup refresh failed (openvibe.network was temporarily
    // unreachable), subsequent refreshes will fix CORS, issuer, and other URL config.
    require('./utils/jobs').every('registry-refresh', 5 * 60 * 1000, async () => {
        try {
            await config.refreshRegistry();
            const freshOrigins = getAllowedOrigins();
            if ([...freshOrigins].join(',') !== [...allowedOrigins].join(',')) {
                allowedOrigins = freshOrigins;
                console.log(`[Config] CORS origins updated after registry refresh: ${[...allowedOrigins].join(', ')}`);
            }
        } catch (err) {
            console.warn('[Config] Periodic registry refresh failed:', err.message);
        }
    }, { jitterMs: 30 * 1000 });
}

/**
 * Boot a restore-drill instance (LIVE_DRILL): open the restored database, bring its schema up to
 * this release the way any boot does, and serve HTTP on HOST:PORT. Nothing else from start() runs:
 * no registry refresh (config comes from the env), no seeding, no chat drain, no socket servers, no
 * RTMP/SFU/JSMPEG, no restream or relay resume, no heartbeat refresh, no jobs of any kind.
 */
async function startDrill() {
    await db.initDb();
    console.log('[Drill] Database ready (DATABASE_URL: the restored copy)');
    // Its port taken: stop (the process-wide handler would log EADDRINUSE and keep running unready).
    server.once('error', (err) => { console.error(`[Drill] HTTP server: ${err.message}`); process.exit(1); });
    // Never fd 3: a drill does not serve on a socket systemd handed over (assertSafe refuses that too).
    server.listen({ port: config.port, host: config.listenHost }, () => {
        _bootComplete = true;
        console.log(`[Drill] Ready: http://${config.host}:${config.port} (reads only)`);
    });
}

// ── Graceful Shutdown ────────────────────────────────────────
function shutdown(signal) {
    _shuttingDown = true;
    if (drill.enabled) {
        // Nothing was started but the HTTP server and the two databases.
        console.log('[Drill] Shutting down');
        _bootComplete = false;
        analyticsStore.close().catch(() => {});
        server.close(async () => { try { await db.close(); } catch { /* */ } process.exit(0); });
        try { server.closeAllConnections(); } catch { /* */ }
        setTimeout(() => process.exit(0), 3000).unref();
        return;
    }
    // Repeated signals reuse the SDK's stop; they must not extend its optional budget.
    if (!stopper.stopping()) shutdownDeadline = performance.now() + SHUTDOWN_DEADLINE_MS;
    stopper.stop(signal); // floating-ok: stop() never rejects
}

process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);

// ── Start Server ─────────────────────────────────────────────
start().catch(err => {
    console.error('[Server] Fatal error:', err);
    process.exit(1);
});
