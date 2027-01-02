/**
 * OpenVibe.Live — Config
 *
 * Loads defaults from env, then resolves registry overrides from openvibe.network
 * when available. Registry overrides take precedence over env values.
 */
require('dotenv').config();

const { resolveRegistryValues, URL_DEFINITIONS } = require('openvibe-shared/url-resolver');
// File locations: all under the data directory (DATA_DIR, else ./data); see paths.js.
const paths = require('./paths');

const DEFAULTS = {
    BASE_URL: 'http://localhost:3000',
    WEBRTC_PUBLIC_URL: 'http://localhost:3000',
    WHIP_PUBLIC_URL: 'http://localhost:3000',
    JSMPEG_PUBLIC_URL: 'http://localhost:3000',
    MEDIASOUP_ANNOUNCED_IP: 'localhost',
    // Public RTMP ingest host shown to streamers (rtmp://ingest.openvibe.live/live)
    RTMP_HOST: 'ingest.openvibe.live',
    TURN_URL: 'turn:turn.openvibe.live',
    OV_NETWORK_URL: 'https://openvibe.network',
    OV_NETWORK_INTERNAL_URL: 'http://127.0.0.1:4000',
};

function normalizeValue(value, type) {
    if (type === 'boolean') {
        if (value === undefined || value === null) return null;
        if (value === true || value === 'true' || value === '1' || value === 1) return true;
        if (value === false || value === 'false' || value === '0' || value === 0 || value === '') return false;
        return null;
    }
    return value;
}

function normalizeTurnUrl(turnUrl) {
    const raw = String(turnUrl || '').trim();
    if (!raw) return '';

    // Accept both turn://host and turn:host forms, normalizing to the
    // canonical WebRTC ICE URL form without double slashes.
    let candidate = raw;
    if (/^turns?:[^/]/i.test(candidate)) {
        candidate = candidate.replace(/^turns?:/i, (s) => s + '//');
    }
    if (!/^turns?:\/\//i.test(candidate)) return '';

    try {
        const url = new URL(candidate);
        if (!url.hostname) return '';
        const protocol = url.protocol.toLowerCase();
        if (protocol !== 'turn:' && protocol !== 'turns:') return '';
        if (url.username || url.password) return '';
        return `${protocol}${url.hostname}${url.port ? `:${url.port}` : ''}${url.pathname}${url.search}`;
    } catch {
        return '';
    }
}

function normalizeRtmpHost(host) {
    const raw = String(host || '').trim();
    if (!raw) return '';
    let cleaned = raw.replace(/^rtmp:\/\//i, '');
    cleaned = cleaned.replace(/\/.*$/, '');
    return cleaned;
}

let _lastUrlLines = '';   // the Effective URLs block last printed
let _registryLogged = false;

function buildConfig(registryValues) {
    registryValues = registryValues || {};
    const getRegistryEntry = (key) => {
        const entry = registryValues[key];
        return entry && typeof entry === 'object' ? entry : { value: null, source: 'default' };
    };

    // Registry renamed this key from BASE_URL to OV_LIVE_URL; accept both plus the env var.
    let baseEntry = getRegistryEntry('OV_LIVE_URL');
    if (baseEntry.source === 'default') baseEntry = getRegistryEntry('BASE_URL');
    if (baseEntry.source === 'default' && process.env.BASE_URL) baseEntry = { value: process.env.BASE_URL, source: 'env' };
    const whipEntry = getRegistryEntry('WHIP_PUBLIC_URL');
    const webRtcEntry = getRegistryEntry('WEBRTC_PUBLIC_URL');
    const jsmpegEntry = getRegistryEntry('JSMPEG_PUBLIC_URL');
    const mediaSoupEntry = getRegistryEntry('MEDIASOUP_ANNOUNCED_IP');
    const openvibeToolsEntry = getRegistryEntry('OV_NETWORK_INTERNAL_URL');
    const openvibeToolsPublicEntry = getRegistryEntry('OV_NETWORK_URL');
    const whipEnabledEntry = getRegistryEntry('WHIP_PUBLIC_URL_ENABLED');
    const rtmpEntry = getRegistryEntry('RTMP_HOST');
    const turnEntry = getRegistryEntry('TURN_URL');
    const turnUrl = normalizeTurnUrl(turnEntry.value || process.env.TURN_URL || DEFAULTS.TURN_URL);

    if (turnEntry.source !== 'default' && !turnUrl) {
        console.warn('[Config] Invalid TURN_URL configured; ICE metadata will be skipped. Expected a turn: or turns: URL with hostname and optional port/path.');
    }

    const baseUrl = baseEntry.source !== 'default' ? baseEntry.value : DEFAULTS.BASE_URL;
    // Derive the public URL for openvibe.network (the SSO/auth provider).
    // Used by getNetworkBase() in auth/routes.js and by issuer verification.
    const openvibeToolsUrl = (openvibeToolsPublicEntry.source !== 'default' && openvibeToolsPublicEntry.value)
        ? openvibeToolsPublicEntry.value
        : (process.env.OV_NETWORK_URL || DEFAULTS.OV_NETWORK_URL);
    const whipPublicUrl = whipEntry.source !== 'default'
        ? whipEntry.value
        : (baseEntry.source !== 'default' ? baseEntry.value : DEFAULTS.WHIP_PUBLIC_URL);
    const webRtcPublicUrl = webRtcEntry.source !== 'default'
        ? webRtcEntry.value
        : (baseEntry.source !== 'default'
            ? baseEntry.value
            : (whipEntry.source !== 'default'
                ? whipEntry.value
                : DEFAULTS.WEBRTC_PUBLIC_URL));
    const jsmpegPublicUrl = jsmpegEntry.source !== 'default'
        ? jsmpegEntry.value
        : (baseEntry.source !== 'default' ? baseEntry.value : DEFAULTS.JSMPEG_PUBLIC_URL);
    const mediasoupAnnouncedIp = process.env.MEDIASOUP_ANNOUNCED_IP
        || (mediaSoupEntry.source !== 'default' ? mediaSoupEntry.value : new URL(baseUrl).hostname);
    const whipEnabledEnv = normalizeValue(process.env.WHIP_PUBLIC_URL_ENABLED, 'boolean');
    const hasExplicitWhipPublicUrl = whipEntry.source !== 'default' || Boolean(process.env.WHIP_PUBLIC_URL);
    const whipEnabled = whipEnabledEnv !== null
        ? whipEnabledEnv
        : (whipEnabledEntry.source !== 'default'
            ? normalizeValue(whipEnabledEntry.value, 'boolean') ?? false
            : (hasExplicitWhipPublicUrl ? true : false));

    const baseUrlSource = baseEntry.source || 'default';
    const webRtcSource = webRtcEntry.source !== 'default'
        ? webRtcEntry.source
        : (baseEntry.source !== 'default'
            ? baseEntry.source
            : (whipEntry.source !== 'default'
                ? whipEntry.source
                : 'default'));
    const whipSource = whipEntry.source !== 'default'
        ? whipEntry.source
        : (baseEntry.source || 'default');
    const mediaSoupSource = mediaSoupEntry.source !== 'default'
        ? mediaSoupEntry.source
        : 'default';

    // The registry refresh rebuilds the config every few minutes; print the block at boot and when it changes only.
    const urlLines = [
        `[Config]  BASE_URL= ${baseUrl} (${baseUrlSource})`,
        `[Config]  WEBRTC_PUBLIC_URL= ${webRtcPublicUrl} (${webRtcSource})`,
        `[Config]  WHIP_PUBLIC_URL= ${whipPublicUrl} (${whipSource})`,
        `[Config]  MEDIASOUP_ANNOUNCED_IP= ${mediasoupAnnouncedIp} (${mediaSoupSource})`,
        `[Config]  OV_NETWORK_URL= ${openvibeToolsUrl || '(not set — SSO base will fall back to https://openvibe.network)'}`,
    ].join('\n');
    if (urlLines !== _lastUrlLines) {
        console.log(`[Config] Effective URLs${_lastUrlLines ? ' (changed)' : ''}:\n${urlLines}`);
        _lastUrlLines = urlLines;
    }

    if (process.env.NODE_ENV === 'production' && baseUrl.includes('localhost')) {
        console.error('[Config] CRITICAL: BASE_URL is localhost in production! CORS will reject all browser requests.');
        console.error('[Config] CRITICAL: Set BASE_URL env var or configure it in the openvibe.network admin registry.');
    }

    return {
        port: parseInt(process.env.PORT || '3000', 10),
        host: process.env.HOST || '0.0.0.0',
        // What the HTTP server binds when systemd did not hand it a socket (LISTEN_FDS). In production that is
        // loopback: nginx is the only client, and HOST (0.0.0.0) is for building URLs, not for binding.
        listenHost: process.env.LISTEN_HOST || (process.env.NODE_ENV === 'production' ? '127.0.0.1' : (process.env.HOST || '0.0.0.0')),
        baseUrl,
        openvibeToolsUrl,   // public-facing URL of the SSO provider (e.g. https://openvibe.network)
        nodeEnv: process.env.NODE_ENV || 'development',
        webrtc: {
            publicUrl: webRtcPublicUrl,
        },
        whip: {
            publicUrl: whipPublicUrl,
            enabled: whipEnabled,
        },
        openvibeToolsInternalUrl: openvibeToolsEntry.value || DEFAULTS.OV_NETWORK_INTERNAL_URL,
        rtmp: {
            port: parseInt(process.env.RTMP_PORT || '1935', 10),
            // What streamers are told to send to: another port than Live's own once OpenRestream's door holds 1935 (docs/media-plane.md).
            publicPort: parseInt(process.env.RTMP_PUBLIC_PORT || process.env.RTMP_PORT || '1935', 10),
            chunkSize: parseInt(process.env.RTMP_CHUNK_SIZE || '60000', 10),
            host: normalizeRtmpHost(process.env.RTMP_HOST || rtmpEntry.value || DEFAULTS.RTMP_HOST),
        },
        // OpenVibe.Media (VOD/clip/paste/thumbnail service) — media-client.js reads the
        // same env vars directly; mirrored here for logging/diagnostics.
        media: {
            url: process.env.MEDIA_URL || 'http://127.0.0.1:4100',
            publicUrl: process.env.MEDIA_PUBLIC_URL || 'https://openvibe.media',
            appId: process.env.MEDIA_APP_ID || 'live',
        },
        cam: {
            url: process.env.CAM_URL || 'https://openvibe.cam',
        },
        // IndexNow (openvibe-shared/indexnow): when INDEXNOW_KEY is set (32 hex chars, one per site),
        // a stream going live pings the channel page and the key file is served at /<key>.txt.
        // Unset: IndexNow is off — no key file, nothing sent.
        indexnow: { key: String(process.env.INDEXNOW_KEY || '').trim() },
        turn: {
            url: turnUrl,
            username: process.env.TURN_USERNAME || '',
            credential: process.env.TURN_CREDENTIAL || '',
        },
        mediasoup: {
            listenIp: process.env.MEDIASOUP_LISTEN_IP || '0.0.0.0',
            announcedIp: mediasoupAnnouncedIp,
            minPort: parseInt(process.env.MEDIASOUP_MIN_PORT || '10000', 10),
            maxPort: parseInt(process.env.MEDIASOUP_MAX_PORT || '10100', 10),
            // With LIVE_MEDIA_PLANE on, the plane binds the lower half of the range and Live's own worker (while the
            // plane is away) the upper half, so the two never take each other's ports (docs/media-plane.md).
            splitPorts() {
                const mid = Math.floor((this.minPort + this.maxPort) / 2);
                return { plane: { min: this.minPort, max: mid }, live: { min: mid + 1, max: this.maxPort } };
            },
            webrtcPort: parseInt(process.env.WEBRTC_PORT || '4443', 10),
            mediaCodecs: [
                {
                    kind: 'audio',
                    mimeType: 'audio/opus',
                    clockRate: 48000,
                    channels: 2,
                },
                {
                    kind: 'video',
                    mimeType: 'video/VP8',
                    clockRate: 90000,
                    // Start high so viewers reach full sharpness immediately instead of
                    // ramping up from a soft low-bitrate image over the first few seconds.
                    parameters: { 'x-google-start-bitrate': 2500 },
                },
                {
                    kind: 'video',
                    mimeType: 'video/H264',
                    clockRate: 90000,
                    parameters: {
                        'packetization-mode': 1,
                        'profile-level-id': '42e01f',
                        'level-asymmetry-allowed': 1,
                    },
                },
            ],
        },
        // Home-page "Star of OpenVibe" spotlight (username). The site setting `star_streamer`
        // (admin settings API) overrides this env default.
        starStreamer: process.env.STAR_STREAMER || '',
        jwt: {
            secret: process.env.JWT_SECRET || 'openvibelive-dev-secret-change-me',
            expiresIn: '7d',
        },
        jsmpeg: {
            publicUrl: jsmpegPublicUrl,
            videoPort: parseInt(process.env.JSMPEG_VIDEO_PORT || '9710', 10),
            audioPort: parseInt(process.env.JSMPEG_AUDIO_PORT || '9711', 10),
        },
        // Live captions (M30): the studio caption engines, the PCM transcription handler and
        // the cue relay stay OFF unless LIVE_CAPTIONS=1 — a rollout flag, not a default.
        captions: {
            enabled: process.env.LIVE_CAPTIONS === '1',
            // Server captions send a partial line (final: false) to the studio after this much of a
            // window is heard (plan 67). Unset, 0 or anything but plain digits ('640.5', '640junk',
            // ' 640'): off, never a truncated number. caption-sessions.js clamps it to the window.
            partialMs: /^[0-9]+$/.test(process.env.LIVE_CAPTION_PARTIAL_MS || '') ? Number(process.env.LIVE_CAPTION_PARTIAL_MS) : 0,
        },
        // Server-rendered public pages (server/seo/pages.js, plan card 79 OPS-06): when a render throws or has not
        // answered after afterMs, the last copy rendered for a signed-out visitor (at most maxAgeMs old) is sent,
        // marked stale, instead of the empty app page. OFF unless LIVE_SEO_STALE=1, and off when either bound is not a
        // usable number of milliseconds (pages.js _staleSettings).
        seoStale: {
            enabled: process.env.LIVE_SEO_STALE === '1',
            afterMs: parseInt(process.env.LIVE_SEO_STALE_AFTER_MS || '3500', 10),
            maxAgeMs: parseInt(process.env.LIVE_SEO_STALE_MAX_AGE_MS || '3600000', 10),
        },
        openvibeBucks: {
            // Bit-style currency: integer bucks, 100 bucks = $1.00 streamer cashout
            // (so 1 buck = $0.01 = one USD cent). Viewers buy at a premium with volume
            // discounts (see public/js/vibes.js pricing tiers) — the spread is the platform margin.
            cashoutBucksPerUsd: 100,
            minCashoutBucks: parseInt(process.env.MIN_CASHOUT_BUCKS || '500', 10), // $5.00
            escrowDays: parseInt(process.env.ESCROW_HOLD_DAYS || '14', 10),
        },
        // VOD, clip and thumbnail files live in OpenVibe.Media; the pre-Media VOD_PATH, CLIPS_PATH, THUMBNAILS_PATH and
        // COLD_STORAGE_PATH settings are gone (shim C-74). MAX_VOD_SIZE_MB still caps uploads (media-proxy/vods.js).
        emotes: {
            path: paths.dir('EMOTES_PATH', 'emotes'),
            maxSizeKb: parseInt(process.env.MAX_EMOTE_SIZE_KB || '2048', 10),
            maxPerUser: parseInt(process.env.MAX_EMOTES_PER_USER || '30', 10),
            // A channel holds up to 30 emotes total (streamer + viewer uploads), first-come until
            // full — then the streamer removes some. No per-uploader sub-cap.
            maxPerChannel: parseInt(process.env.MAX_EMOTES_PER_CHANNEL || '30', 10),
            maxPerUploaderPerChannel: parseInt(process.env.MAX_EMOTES_PER_UPLOADER_PER_CHANNEL || '30', 10),
            ffzCacheTtl: parseInt(process.env.FFZ_CACHE_TTL || '3600', 10),
            bttvCacheTtl: parseInt(process.env.BTTV_CACHE_TTL || '3600', 10),
            sevenTvCacheTtl: parseInt(process.env.SEVENTV_CACHE_TTL || '3600', 10),
        },
        sounds: {
            path: paths.dir('SOUNDS_PATH', 'sounds'),
            maxSizeKb: parseInt(process.env.MAX_SOUND_SIZE_KB || '2048', 10),   // 2MB per clip
            defaultMaxSeconds: parseInt(process.env.SOUND_DEFAULT_MAX_SECONDS || '10', 10),
            maxPerChannel: parseInt(process.env.MAX_SOUNDS_PER_CHANNEL || '150', 10),
            maxPerUploaderPerChannel: parseInt(process.env.MAX_SOUNDS_PER_UPLOADER_PER_CHANNEL || '10', 10),
        },
        paypal: {
            clientId: process.env.PAYPAL_CLIENT_ID || '',
            clientSecret: process.env.PAYPAL_CLIENT_SECRET || '',
            mode: process.env.PAYPAL_MODE || 'sandbox',
        },
    };
}

const initialRegistry = resolveRegistryValues(process.env, {}, {}, URL_DEFINITIONS) || {};
const config = buildConfig(initialRegistry);

async function refreshRegistry() {
    if (!config.openvibeToolsInternalUrl || !process.env.OV_OAUTH_CLIENT_SECRET) {
        console.warn('[Config] Skipping registry refresh: missing internal URL, or neither a service identity nor an internal API key');
        return config;
    }

    try {
        const url = `${config.openvibeToolsInternalUrl.replace(/\/$/, '')}/internal/url-registry/resolved`;
        // A service token (identity.subject.resolve) where one can be had; the key only as its fallback.
        const auth = await require('./net/network-principal').headersFor('/internal/url-registry/resolved');
        const res = await fetch(url, {
            method: 'GET',
            headers: {
                ...auth,
                'Accept': 'application/json',
            },
            // Without a deadline this call can hang, and it runs during startup — an unreachable
            // or slow openvibe.network used to stall the whole boot, which during a deploy means
            // the site stays down until the fetch gives up. Config falls back to env defaults.
            signal: AbortSignal.timeout ? AbortSignal.timeout(3000) : undefined,
        });
        if (!res.ok) {
            console.warn('[Config] Failed to refresh URL registry from openvibe.network:', res.status);
            return config;
        }
        const body = await res.json();
        if (!body.registry || typeof body.registry !== 'object') {
            console.warn('[Config] Invalid registry response from openvibe.network:', JSON.stringify(body).slice(0, 200));
            return config;
        }

        const registry = Object.fromEntries(
            Object.entries(body.registry).map(([key, entry]) => {
                if (entry && typeof entry === 'object' && Object.prototype.hasOwnProperty.call(entry, 'value')) {
                    return [key, { value: entry.value, source: entry.source || 'admin' }];
                }
                return [key, { value: entry, source: 'admin' }];
            })
        );
        const updated = buildConfig(registry);
        Object.assign(config, updated);
        // The refresh runs every few minutes; the Effective URLs block (buildConfig) says when anything changed.
        if (!_registryLogged) console.log('[Config] URL registry loaded from openvibe.network resolved registry');
        _registryLogged = true;
    } catch (err) {
        console.warn('[Config] Unable to load URL registry from openvibe.network:', err.message);
    }
    return config;
}

config.refreshRegistry = refreshRegistry;
config._normalizeTurnUrl = normalizeTurnUrl;
module.exports = config;
