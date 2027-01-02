/**
 * OpenVibe.Live — Restream API Routes
 * 
 * CRUD endpoints for managing restream destinations (YouTube, Twitch, Kick, Custom RTMP).
 * Start/stop endpoints for controlling active restreams on live streams.
 * Status endpoint returns real-time FFmpeg process status per destination.
 */
const express = require('express');

const db = require('../db/database');
const { can } = require('../auth/permissions');
const { requireAuth, verifiedNetworkToken } = require('../auth/auth');
const restreamManager = require('./restream-manager');
const restreamIssues = require('./restream-issues');
const restreamPlaces = require('./restream-places');
const billingActions = require('../monetization/billing-actions');
const money = require('../monetization/money-authority');
const chatRelayService = require('../integrations/chat-relay-service');
// Where a person's destinations are: Live's rows, or OpenRestream for a person on it (server/openre/destinations.js).
// Both answer Live's row shape, so every answer below is the same for both.
const { forUser: destinationsOf, ownOf } = require('../openre/destinations');
const liveFeed = require('../openre/live-feed');
// An answer OpenRestream gave that the person can act on (an address it refuses, a held destination) keeps its status.
const failStatus = (err) => (err && err.status >= 400 && err.status < 500 ? err.status : 500);

const router = express.Router();
// While a person's restreams are moved to OpenRestream no request here runs, and a move waits for the ones in flight
// (server/openre/move.js): a change lands wholly on one side, before the move or after it, and is never lost.
router.use(require('../openre/move').enter);

/**
 * A slot ingested by OpenRestream (ingest_authority = 'openre') restreams from OpenRestream: its
 * destinations are managed there (openre.stream), so Live refuses to edit or run them here rather
 * than letting two systems push the same stream. Slots on Live's own ingest are unaffected.
 */
async function refuseIfOpenre(res, managedStreamId) {
    const openre = require('../openre/authority');
    if (!await openre.slotIsOpenre(managedStreamId)) return false;
    const slot = await openre.slotById(managedStreamId);
    res.status(409).json({
        error: 'Restreaming for this stream slot is managed on OpenRe.Stream',
        managed_by: 'openre',
        manage_url: require('../openre/openre-client').manageUrl(slot && slot.openre_stream_id),
    });
    return true;
}

const VALID_PLATFORMS = ['youtube', 'twitch', 'kick', 'custom'];
const VALID_QUALITY_PRESETS = ['auto', 'low', 'medium', 'high', 'ultra', 'source'];
const VALID_ENCODER_PRESETS = ['ultrafast', 'superfast', 'veryfast', 'faster', 'fast', 'medium', 'slow'];
const MAX_DESTINATIONS = 10;

/**
 * Ingest URLs we are willing to hand to ffmpeg.
 *
 * server_url arrives from the client and ends up as ffmpeg's *output* argument. ffmpeg picks its
 * output protocol from that URL, and `-f flv` only fixes the container — so a bare path or a
 * file: URL makes ffmpeg write an FLV file wherever the service user can write, and an http: URL
 * makes it talk to whatever host is named. Overwriting something under public/js/ would be enough
 * to serve arbitrary script to every visitor.
 *
 * Nothing but a live-streaming protocol with a real host is accepted. Private and loopback hosts
 * are deliberately still allowed: restreaming to a box on your own LAN is a legitimate setup, and
 * the local RTMP server is already reachable to any signed-in user by other means.
 */
const ALLOWED_INGEST_PROTOCOLS = new Set(['rtmp:', 'rtmps:', 'srt:']);
function validateIngestUrl(raw) {
    const value = String(raw || '').trim();
    if (!value) return { ok: false, error: 'Server URL is required' };
    if (value.length > 2048) return { ok: false, error: 'Server URL is too long' };
    // Control characters and whitespace would let a value split into extra ffmpeg arguments or
    // smuggle a newline into a log line.
    if (/[\s\u0000-\u001f\u007f]/.test(value)) return { ok: false, error: 'Server URL contains invalid characters' };
    let u;
    try { u = new URL(value); } catch { return { ok: false, error: 'Server URL must be a full rtmp:// or rtmps:// address' }; }
    if (!ALLOWED_INGEST_PROTOCOLS.has(u.protocol)) {
        return { ok: false, error: `Server URL must start with rtmp://, rtmps:// or srt:// (got "${u.protocol.replace(':', '')}")` };
    }
    if (!u.hostname) return { ok: false, error: 'Server URL needs a hostname' };
    return { ok: true, value };
}

/** Platform presets with default RTMP server URLs and UI metadata. */
const PLATFORM_PRESETS = {
    youtube: { name: 'YouTube', defaultServerUrl: 'rtmp://a.rtmp.youtube.com/live2', icon: 'fa-brands fa-youtube', color: '#ff0000' },
    twitch:  { name: 'Twitch', defaultServerUrl: 'rtmps://live.twitch.tv/app', icon: 'fa-brands fa-twitch', color: '#9146ff' },
    kick:    { name: 'Kick', defaultServerUrl: '', icon: 'fa-brands fa-kick', color: '#53fc18' },
    custom:  { name: 'Custom RTMP', defaultServerUrl: '', icon: 'fa-solid fa-globe', color: '#888' },
};

/**
 * Sanitize a destination for the client — mask stream key.
 */
function sanitizeDest(d) {
    if (!d) return d;
    let cooldownMs = 0;
    try { cooldownMs = db.restreamDestinationCooldownMs(d); } catch { /* no cooldown */ }
    const diagnostic = d.last_error ? restreamIssues.fromStored(d.last_error, d.platform) : null;
    const issue = cooldownMs > 0 ? restreamIssues.forStatus(restreamIssues.issue('paused', d.platform), { status: 'cooldown' }) : null;
    return {
        ...d,
        stream_key: d.stream_key ? '****' + d.stream_key.slice(-4) : '',
        has_key: !!d.stream_key,
        quality_preset: d.quality_preset || 'auto',
        channel_url: d.channel_url || '',
        chat_relay: !!d.chat_relay,
        keep_title: Number(d.keep_title) === 1,
        page_error: d.page_error || null,
        // "Your Twitch page" on the card (public/js/page-there.js): a linked account, with LIVE_PAGES_ELSEWHERE on.
        page_there: process.env.LIVE_PAGES_ELSEWHERE === '1' && d.connection_id != null && ['twitch', 'youtube', 'kick'].includes(d.platform),
        // The permission a Link again asks for, when the site's answer was that one is missing.
        page_relink_scope: Number(d.keep_title) === 1 && /needs one more permission/.test(d.page_error || '')
            ? (require('../profiles-elsewhere').sites[d.platform]?.fields().name.scope || null) : null,
        transport: /^srt:\/\//i.test(String(d.server_url || '')) ? 'srt' : 'rtmp',
        srt_latency_ms: d.srt_latency_ms || null,
        srt_passphrase: undefined,                       // never leaves the server
        captions_url: undefined,                         // YouTube's caption address: sealed at OpenRestream, never shown
        has_srt_passphrase: !!d.srt_passphrase,
        powerchat_relay: d.powerchat_relay !== 0,
        powerchat_count_views: d.powerchat_count_views !== 0,
        // Circuit-breaker status — non-zero when the destination is paused after repeated failures.
        cooldown_ms: cooldownMs,
        cooldown_until: d.cooldown_until || null,
        consecutive_failures: d.consecutive_failures || 0,
        last_error: restreamIssues.safeText(diagnostic),
        issue,
    };
}

async function getLiveStreamForDestination(dest, userId, requestedStreamId) {
    const liveStreams = await db.getLiveStreamsByUserId(userId) || [];
    if (dest.managed_stream_id) {
        return liveStreams.find(s => s.managed_stream_id === dest.managed_stream_id) || null;
    }
    if (requestedStreamId) {
        // Slot-only: an unbound destination may only feed a stream that has no slot either.
        return liveStreams.find(s => s.id === parseInt(requestedStreamId, 10) && !s.managed_stream_id) || null;
    }
    // Destination has no managed_stream_id (legacy unbound row — DB backfill not yet run).
    // Return null so start/stop returns a clear error rather than silently picking any stream.
    console.warn(`[Restream] Destination ${dest.id} has no managed_stream_id; refusing to pick first live stream. Assign the destination to a stream slot.`);
    return null;
}

async function getLiveStreamsForDestination(dest, userId) {
    const liveStreams = await db.getLiveStreamsByUserId(userId) || [];
    if (dest.managed_stream_id) {
        return liveStreams.filter(s => s.managed_stream_id === dest.managed_stream_id);
    }
    return liveStreams;
}

/**
 * Parse and validate custom encoding override fields from request body.
 * Returns only fields that are present and valid; null values clear overrides.
 */
function parseCustomOverrides(body) {
    const overrides = {};

    if (body.custom_video_bitrate !== undefined) {
        const v = body.custom_video_bitrate === null ? null : parseInt(body.custom_video_bitrate, 10);
        overrides.custom_video_bitrate = (v !== null && Number.isFinite(v) && v >= 500 && v <= 50000) ? v : null;
    }
    if (body.custom_audio_bitrate !== undefined) {
        const v = body.custom_audio_bitrate === null ? null : parseInt(body.custom_audio_bitrate, 10);
        overrides.custom_audio_bitrate = (v !== null && Number.isFinite(v) && v >= 32 && v <= 512) ? v : null;
    }
    if (body.custom_fps !== undefined) {
        const v = body.custom_fps === null ? null : parseInt(body.custom_fps, 10);
        overrides.custom_fps = (v !== null && Number.isFinite(v) && v >= 15 && v <= 120) ? v : null;
    }
    if (body.custom_encoder_preset !== undefined) {
        overrides.custom_encoder_preset = VALID_ENCODER_PRESETS.includes(body.custom_encoder_preset)
            ? body.custom_encoder_preset : null;
    }
    // SRT options. Latency is the receiver's buffer window (libsrt default 120ms); the passphrase
    // must be 10–79 characters per the SRT spec. An empty string clears the passphrase; leaving the
    // field out keeps the stored one (the form never sees the stored value).
    if (body.srt_latency_ms !== undefined) {
        const v = body.srt_latency_ms === null || body.srt_latency_ms === '' ? null : parseInt(body.srt_latency_ms, 10);
        overrides.srt_latency_ms = (v !== null && Number.isFinite(v) && v >= 20 && v <= 8000) ? v : null;
    }
    if (body.srt_passphrase !== undefined && body.srt_passphrase !== '__keep__') {
        const v = body.srt_passphrase === null ? '' : String(body.srt_passphrase);
        overrides.srt_passphrase = v.length >= 10 && v.length <= 79 ? v : null;
    }

    return overrides;
}

/** A BCP 47 tag as OpenRestream reads it (its server/captions/lines.js langOf): "pt-br" → "pt-BR", "zh-Hant-TW" kept; or null. */
function captionsLang(raw) {
    if (typeof raw !== 'string' || raw.length > 20 || !/^[A-Za-z]{2,3}(-[A-Za-z0-9]{1,8}){0,3}$/.test(raw)) return null;
    try { return Intl.getCanonicalLocales(raw)[0]; } catch { return null; }
}

/**
 * A place's captions (OpenRestream's OPENRE_CAPTIONS, its docs/captions.md): the switch, the language of the lines it
 * gets, and for YouTube the caption address. Only for a person whose places are on OpenRestream, and on an edit only
 * for a place it answered them for (captions on there); anything else is left out, as before. Turned on without a
 * language, the channel's own: the language Live sends its lines in (server/openre/captions-out.js). The address is
 * passed on and never kept or logged here: OpenRestream checks it and seals it. A place that takes none is refused
 * there (400 openre.captions_not_here, with the reason). A new place starts off unless the switch is sent on; the
 * language and address sent with it are kept either way. → { fields } or { error } for a 400.
 */
async function captionFields(body, store, userId, dest = null) {
    if (store.by !== 'openre' || (dest && typeof dest.captions !== 'boolean')) return { fields: {} };
    const f = {};
    // A new place starts off unless its person turns it on; what they chose for it (a language, an address) is kept.
    if (body.captions !== undefined) f.captions = body.captions === true ? 1 : 0;
    if (body.captions_lang !== undefined) {
        const raw = body.captions_lang == null ? '' : String(body.captions_lang).trim();
        const lang = raw ? captionsLang(raw) : null;
        if (raw && !lang) return { error: 'Choose the language you speak on stream.' };
        f.captions_lang = lang;
    }
    if (f.captions === 1 && !f.captions_lang && !(dest && dest.captions_lang)) f.captions_lang = await require('../i18n/translate').channelLanguage(userId);
    if (body.captions_url === null) f.captions_url = null;
    else if (typeof body.captions_url === 'string' && body.captions_url.trim()) f.captions_url = body.captions_url.trim().slice(0, 2000);
    return { fields: f };
}

/** The languages the Restream tab offers for a place's captions, and the channel's own (chosen first). */
async function captionChoices(userId) {
    const t = require('../i18n/translate');
    return { lang: await t.channelLanguage(userId), langs: Object.entries(t.LANG_NAMES).map(([code, name]) => ({ code, name })) };
}

// ── GET /presets — platform hints for the client ─────────────
router.get('/presets', requireAuth, (req, res) => {
    res.json({
        presets: PLATFORM_PRESETS,
        qualityPresets: restreamManager.constructor.getQualityPresets(),
        encoderPresets: VALID_ENCODER_PRESETS,
    });
});

// ── GET /destinations — list user's restream destinations ────
// ?managed_stream_id=N — that stream slot's destinations only.
// No slot — only the unbound (legacy, slot-less) destinations: the same set a stream with no
// slot would restream to. ?all=1 lists every destination the account owns, for management.
router.get('/destinations', requireAuth, async (req, res) => {
    try {
        const managedStreamId = req.query.managed_stream_id ? parseInt(req.query.managed_stream_id) : null;
        const store = await destinationsOf(req.user.id);
        let dests;
        if (managedStreamId) {
            // Verify ownership
            const ms = await db.getManagedStreamById(managedStreamId);
            if (!ms || ms.user_id !== req.user.id) {
                return res.status(403).json({ error: 'Not your stream slot' });
            }
            dests = await store.forSlot(req.user.id, managedStreamId) || [];
        } else if (req.query.all === '1' || req.query.all === 'true') {
            dests = await store.ofUser(req.user.id) || [];
        } else {
            dests = await store.forSlot(req.user.id, null) || [];
        }
        // Captions on there (OpenRestream answered a place's switch): the languages for the form.
        const captions = dests.some((d) => typeof d.captions === 'boolean') ? await captionChoices(req.user.id) : null;
        res.json({ destinations: dests.map(sanitizeDest), ...(captions ? { captions } : {}) });
    } catch (err) {
        console.error('[Restream] List destinations error:', err.message);
        res.status(500).json({ error: 'Failed to load restream destinations' });
    }
});

// ── GET /places — how many destinations this person may send a stream to, and why ───
router.get('/places', requireAuth, async (req, res) => {
    try {
        const allowance = await restreamPlaces.allowanceOf(req.user.id, Date.now(), { take: false });
        const more = await restreamPlaces.offerFor(req.user.id, allowance, { trace: req.headers });
        res.json({ ...allowance, more, text: restreamPlaces.say(allowance) });
    } catch (err) {
        console.error('[Restream] places error:', err.message);
        res.status(500).json({ error: 'Failed to read your restream places' });
    }
});

// ── POST /places/buy — more places at the offer the person saw; POST /places/stop — no renewal ───
// Billing sells them (its restream places plan, off until the owner prices it) and charges only that offer: a changed
// price answers 409 and charges nothing. The places count in the limit once Billing grants them.
const placesError = (res, err) => {
    if (billingActions.sendError(res, err, { insufficientStatus: 402, insufficient: 'Not enough Vibes for more places. Nothing was charged.' })) return;
    // Not Billing's answer: it may have come after Billing acted (Live's journal), so it never says nothing was charged.
    console.error('[Restream] places purchase error:', err.message);
    res.status(500).json({ error: 'Your places could not be changed right now. Check your places and your Vibes before trying again.' });
};
// Billing has acted: the answer is ok whatever Live's summary does (a retry would only replay the purchase).
const placesAnswer = async (req, res, out) => {
    const plan = (out && out.plan) || null;
    let summary;
    try {
        const allowance = await restreamPlaces.allowanceOf(req.user.id, Date.now(), { take: false });
        summary = { ...allowance, more: await restreamPlaces.offerFor(req.user.id, allowance, { trace: req.headers }), text: restreamPlaces.say(allowance) };
    } catch (err) {
        console.error('[Restream] places summary error:', err.message);
        summary = { text: 'Done. Reload the page to see your places.' };
    }
    res.json({ ok: true, plan, ...summary });
};
router.post('/places/buy', requireAuth, money.guardWrite, async (req, res) => {
    const offer = restreamPlaces.offerFromBody(req.body && req.body.offer);
    if (!offer) return res.status(400).json({ error: 'Show the price again, then buy.', code: 'invalid_offer' });
    try { await placesAnswer(req, res, await restreamPlaces.buy(req, offer)); } catch (err) { placesError(res, err); }
});
router.post('/places/stop', requireAuth, money.guardWrite, async (req, res) => {
    try { await placesAnswer(req, res, await restreamPlaces.stop(req)); } catch (err) { placesError(res, err); }
});

// ── GET/PUT /where — where a slot's restreams run: OpenVibe's server or the person's own machine (server/openre/where.js,
// off until LIVE_OWN_MACHINES). GET ?managed_stream_id=N; PUT { managed_stream_id, where: 'server'|'own' }.
const whereAnswer = async (res, run) => {
    const where = require('../openre/where');
    try {
        res.set('Cache-Control', 'no-store').json(await run(where));
    } catch (err) {
        if (err instanceof where.WhereError) return res.status(err.status).json({ error: err.message, code: err.code });
        console.error('[Restream] where error:', err.message);
        res.status(502).json({ error: 'Could not reach your restream settings right now. Try again soon.' });
    }
};
// ?sheet=1: the sheet asks, so the person's paired Link machines are read too (with the verified Network session only).
router.get('/where', requireAuth, (req, res) => whereAnswer(res, (w) => w.read(req.user.id, parseInt(req.query.managed_stream_id, 10),
    { token: req.authSource === 'network' ? verifiedNetworkToken(req) : null, sheet: req.query.sheet === '1' })));
router.put('/where', requireAuth, (req, res) => whereAnswer(res, (w) => w.set(req.user.id, parseInt(req.body && req.body.managed_stream_id, 10), String((req.body && req.body.where) || ''))));
// POST /where/pairing { managed_stream_id } → { command, expires_at, fresh }: the sheet's one command, with a pairing
// code OpenVibe.Network makes for this person now, asked with the Network session this request was verified with.
router.post('/where/pairing', requireAuth, (req, res) => whereAnswer(res, (w) => w.pairing(req.user.id, parseInt(req.body && req.body.managed_stream_id, 10),
    req.authSource === 'network' ? verifiedNetworkToken(req) : null)));
// PUT /where/fallback { managed_stream_id, on }: if the machine goes away, OpenVibe's server takes over (own_fallback).
router.put('/where/fallback', requireAuth, (req, res) => whereAnswer(res, (w) => w.setFallback(req.user.id, parseInt(req.body && req.body.managed_stream_id, 10), req.body && req.body.on)));

// ── GET /hold?managed_stream_id=N, POST /hold/end { managed_stream_id } — the slot's session held on the card ───
// (server/openre/live-feed.js release): the places show "Back in a moment" while OBS is away, for the person's minutes
// there. { held: false } when none; End now ends it at once. Read as the person: only their own slot's is found.
const HOLD_MINUTES = [0, 2, 5, 15, 60];   // OpenRestream's server/hold.js (5 unless the person chose another)
router.get('/hold', requireAuth, async (req, res) => {
    res.set('Cache-Control', 'no-store');
    const slotId = parseInt(req.query.managed_stream_id, 10);
    const h = liveFeed.heldOf(req.user.id, slotId);
    if (!h) return res.json({ held: false });
    const client = require('../openre/openre-client');
    let lostAt = h.at, minutes = null;
    try {
        const s = await client.getSession(h.sessionId);
        if (s && s.state === 'ended') { liveFeed.forgetHeld(h); return res.json({ held: false }); }
        lostAt = Date.parse(s && s.media_info && s.media_info.source_lost_at) || h.at;
    } catch { /* not read: from when Live let go */ }
    try {
        const m = Number((((await client.streamForSlot(slotId)) || {}).hold || {}).minutes);
        if (HOLD_MINUTES.includes(m)) minutes = m;
    } catch { /* not read: the line says it without a number (unknown is not "off") */ }
    // OBS came back (or it was ended) while OpenRestream was read: that hold is over, whatever the reads said.
    if (liveFeed.heldOf(req.user.id, slotId) !== h) return res.json({ held: false });
    const since = new Date(lostAt).toISOString();
    if (minutes === null) return res.json({ held: true, minutes_left: null, since });
    const msLeft = lostAt + minutes * 60000 - Date.now();
    if (!minutes || msLeft <= 0) return res.json({ held: false });   // no card (off), or its minutes are over there
    res.json({ held: true, minutes_left: Math.max(1, Math.ceil(msLeft / 60000)), since });
});
router.post('/hold/end', requireAuth, async (req, res) => {
    try {
        const ended = await liveFeed.endHeldFor(req.user.id, parseInt(req.body && req.body.managed_stream_id, 10));
        res.json({ ok: true, ended });
    } catch (err) {
        console.error('[Restream] hold end error:', err.message);
        res.status(502).json({ error: 'Could not end it on your places right now. Try again.' });
    }
});

// ── POST /destinations — create a new restream destination ───
router.post('/destinations', requireAuth, async (req, res) => {
    try {
        const { platform, name, server_url, stream_key, enabled, auto_start, quality_preset, managed_stream_id } = req.body;

        if (!platform || !VALID_PLATFORMS.includes(platform)) {
            return res.status(400).json({ error: `Invalid platform. Must be one of: ${VALID_PLATFORMS.join(', ')}` });
        }

        if (quality_preset && !VALID_QUALITY_PRESETS.includes(quality_preset)) {
            return res.status(400).json({ error: `Invalid quality preset. Must be one of: ${VALID_QUALITY_PRESETS.join(', ')}` });
        }

        // Validate managed_stream_id ownership if provided
        let resolvedSlotId = null;
        if (managed_stream_id) {
            const ms = await db.getManagedStreamById(parseInt(managed_stream_id));
            if (!ms || ms.user_id !== req.user.id) {
                return res.status(403).json({ error: 'Not your stream slot' });
            }
            resolvedSlotId = ms.id;
        }

        if (resolvedSlotId && await refuseIfOpenre(res, resolvedSlotId)) return;

        // Enforce a reasonable limit per slot (or globally if no slot)
        const store = await destinationsOf(req.user.id);
        const existing = resolvedSlotId
            ? (await store.ofSlot(resolvedSlotId) || [])
            : (await store.ofUser(req.user.id) || []);
        if (existing.length >= MAX_DESTINATIONS) {
            return res.status(400).json({ error: `Maximum ${MAX_DESTINATIONS} restream destinations allowed` });
        }
        // Places by the order people first restream (the owner, 12-07): every destination for the first 10, then 5,
        // 3 and 2; what a slot had on launch day is kept until 2027-03-08 (server/streaming/restream-places.js).
        const allowance = await restreamPlaces.allowanceOf(req.user.id);
        if (existing.length >= allowance.limit) {
            // Billing's quote, with the button on Go live to buy it (restream-places.js offerFor).
            const more = await restreamPlaces.offerFor(req.user.id, allowance, { trace: req.headers });
            return res.status(402).json({
                error: `${restreamPlaces.say(allowance)} This stream already sends to ${existing.length}.${more && more.text ? ` ${more.text}` : ''}`,
                code: 'restream.places', places: { ...allowance, more },
            });
        }

        const captions = await captionFields(req.body, store, req.user.id);
        if (captions.error) return res.status(400).json({ error: captions.error });

        const typedKey = typeof stream_key === 'string' ? stream_key.trim() : '';
        if (!typedKey) {
            // On OpenRestream a Twitch, Kick or YouTube place may have no key when that account is connected there: its
            // OPENRE_ACCOUNT_KEYS fills it at go-live (server/openre/accounts.js givesKey). Anybody else types one.
            const accounts = require('../openre/accounts');
            const byAccount = store.by === 'openre' && accounts.PLATFORMS.includes(platform);
            if (!byAccount) return res.status(400).json({ error: 'Stream key is required' });
            if (!await accounts.givesKey(req.user.id, platform)) {
                const name = accounts.NAMES[platform];
                return res.status(400).json({ error: `Paste the stream key. Or connect your ${name} account under Your accounts first: then the key comes from it by itself.`, code: 'restream.key_needed' });
            }
        }

        // Auto-fill server URL from platform preset if not provided
        let finalUrl = server_url?.trim() || '';
        if (!finalUrl && PLATFORM_PRESETS[platform]?.defaultServerUrl) {
            finalUrl = PLATFORM_PRESETS[platform].defaultServerUrl;
        }
        const checked = validateIngestUrl(finalUrl);
        if (!checked.ok) return res.status(400).json({ error: checked.error });
        finalUrl = checked.value;

        const dest = await store.create(req.user.id, {
            platform,
            managed_stream_id: resolvedSlotId,
            name: name?.trim() || PLATFORM_PRESETS[platform]?.name || platform,
            server_url: finalUrl,
            ...(typedKey ? { stream_key: typedKey } : {}),
            enabled: enabled !== false ? 1 : 0,
            auto_start: auto_start ? 1 : 0,
            quality_preset: quality_preset || 'auto',
            channel_url: req.body.channel_url?.trim() || null,
            chat_relay: req.body.chat_relay ? 1 : 0,
            powerchat_relay: (req.body.powerchat_relay === undefined || req.body.powerchat_relay) ? 1 : 0,
            powerchat_count_views: (req.body.powerchat_count_views === undefined || req.body.powerchat_count_views) ? 1 : 0,
            ...parseCustomOverrides(req.body),
            ...captions.fields,
        });

        // Auto-start chat relay if enabled on a live stream
        if (dest.chat_relay && dest.channel_url) {
            // It may read OpenRestream (a person restreaming there): a refusal there is a line in the log, never an unhandled one.
            chatRelayService.syncForUser(req.user.id).catch((err) => {
                console.warn('[ChatRelay] Sync after create failed:', err.message);
            });
        }

        res.json({ destination: sanitizeDest(dest) });
    } catch (err) {
        console.error('[Restream] Create destination error:', err.message);
        res.status(failStatus(err)).json({ error: err.message || 'Failed to create restream destination' });
    }
});

// ── PUT /destinations/:id — update a destination ─────────────
router.put('/destinations/:id', requireAuth, async (req, res) => {
    try {
        const store = await destinationsOf(req.user.id);
        const dest = await store.get(parseInt(req.params.id));
        if (!dest || dest.user_id !== req.user.id) {
            return res.status(404).json({ error: 'Destination not found' });
        }
        if (await refuseIfOpenre(res, dest.managed_stream_id)) return;

        const updates = {};
        if (req.body.name !== undefined) updates.name = req.body.name?.trim() || dest.name;
        if (req.body.server_url !== undefined) {
            const raw = req.body.server_url?.trim();
            if (raw) {
                const v = validateIngestUrl(raw);
                if (!v.ok) return res.status(400).json({ error: v.error });
                updates.server_url = v.value;
            } else {
                updates.server_url = dest.server_url;
            }
        }
        if (req.body.stream_key !== undefined && req.body.stream_key.trim()) {
            updates.stream_key = req.body.stream_key.trim();
        }
        if (req.body.enabled !== undefined) updates.enabled = req.body.enabled ? 1 : 0;
        if (req.body.auto_start !== undefined) updates.auto_start = req.body.auto_start ? 1 : 0;
        if (req.body.quality_preset !== undefined) {
            if (!VALID_QUALITY_PRESETS.includes(req.body.quality_preset)) {
                return res.status(400).json({ error: `Invalid quality preset. Must be one of: ${VALID_QUALITY_PRESETS.join(', ')}` });
            }
            updates.quality_preset = req.body.quality_preset;
        }
        // Custom encoding overrides
        Object.assign(updates, parseCustomOverrides(req.body));
        const captions = await captionFields(req.body, store, req.user.id, dest);
        if (captions.error) return res.status(400).json({ error: captions.error });
        Object.assign(updates, captions.fields);

        // Channel URL + chat relay
        if (req.body.channel_url !== undefined) updates.channel_url = req.body.channel_url?.trim() || null;
        if (req.body.chat_relay !== undefined) updates.chat_relay = req.body.chat_relay ? 1 : 0;
        if (req.body.powerchat_relay !== undefined) updates.powerchat_relay = req.body.powerchat_relay ? 1 : 0;
        if (req.body.powerchat_count_views !== undefined) updates.powerchat_count_views = req.body.powerchat_count_views ? 1 : 0;

        // The title saved on OpenVibe kept there too (server/profiles-elsewhere): only a destination linked to an account.
        // A link made without the scope it needs keeps restreaming; the answer says how to give it (relink_url).
        let relinkUrl = null;
        if (req.body.keep_title !== undefined) {
            const on = req.body.keep_title ? 1 : 0;
            if (on && (!['twitch', 'youtube', 'kick'].includes(dest.platform) || dest.connection_id == null)) {
                return res.status(400).json({ error: 'Keeping the title needs a Twitch, YouTube or Kick account linked to this destination.' });
            }
            updates.keep_title = on;
            const scope = on ? require('../profiles-elsewhere').sites[dest.platform].fields().name.scope : null;
            if (scope && !require('../profiles-elsewhere/linked').hasScope(await db.getPlatformConnectionById(dest.connection_id), scope)) {
                relinkUrl = `/api/restream/oauth/${dest.platform}/start?managed_stream_id=${dest.managed_stream_id || ''}&scope=${encodeURIComponent(scope)}`;
            }
        }

        // Managed stream ID (slot assignment)
        if (req.body.managed_stream_id !== undefined) {
            if (req.body.managed_stream_id) {
                const ms = await db.getManagedStreamById(parseInt(req.body.managed_stream_id));
                if (!ms || ms.user_id !== req.user.id) {
                    return res.status(403).json({ error: 'Not your stream slot' });
                }
                if (await refuseIfOpenre(res, ms.id)) return;
                updates.managed_stream_id = ms.id;
            } else {
                updates.managed_stream_id = null;
            }
        }

        if (updates.keep_title !== undefined) {
            const site = require('../profiles-elsewhere').sites[dest.platform];
            await store.setPageError(dest, relinkUrl ? `${site.label} needs one more permission to change your title. Link ${site.label} again to give it.` : null);
        }
        const updated = await store.update(dest, updates);
        if (!updated) return res.status(404).json({ error: 'Destination not found' });
        const changed = (key) => updates[key] !== undefined && updates[key] !== dest[key];
        const relayRetargeted = changed('channel_url') || changed('managed_stream_id');
        const relayDisabled = changed('chat_relay') && updates.chat_relay === 0;
        if (updates.enabled === 0 || relayDisabled || relayRetargeted) chatRelayService.stopForDestination(dest.id);
        if (updates.enabled === 0 || relayRetargeted || changed('server_url') || changed('stream_key')
            || (dest.platform === 'kick' && relayDisabled)) {
            restreamManager.clearDestinationViewerCount(dest.id);
        }

        // Fixing a broken destination (new stream key, or re-enabling it) is the streamer's signal
        // that it should work now — lift any failure cooldown so it retries on the next go-live.
        if (updates.stream_key !== undefined || updates.server_url !== undefined || updates.enabled === 1) {
            try { await store.clearCooldown(dest); } catch { /* */ }
        }

        // If the destination was just DISABLED, stop any active video restream to it right now —
        // otherwise it keeps pushing to Twitch/Kick/etc. for a stream that's already live.
        if (updates.enabled === 0) {
            try {
                const liveStreams = await getLiveStreamsForDestination(dest, req.user.id) || [];
                for (const s of liveStreams) {
                    try { restreamManager.stopRestream(s.id, dest.id); } catch { /* */ }
                    try { chatRelayService.stopBridge(s.id, dest.id); } catch { /* */ }
                }
                if (liveStreams.length) console.log(`[Restream] Destination ${dest.id} (${dest.name || dest.platform || ''}) disabled — stopped active restream on ${liveStreams.length} live stream(s)`);
            } catch (err) { console.warn('[Restream] stop-on-disable failed:', err.message); }
        }

        // If chat_relay or channel_url changed, sync relay bridges for live streams
        if (updates.chat_relay !== undefined || relayRetargeted || updates.enabled !== undefined) {
            chatRelayService.syncForUser(req.user.id).catch((err) => {
                console.warn('[ChatRelay] Sync after update failed:', err.message);
            });
        }

        res.json({ destination: sanitizeDest(updated), ...(relinkUrl ? { relink_url: relinkUrl } : {}) });
    } catch (err) {
        console.error('[Restream] Update destination error:', err.message);
        res.status(failStatus(err)).json({ error: err.message || 'Failed to update destination' });
    }
});

// ── DELETE /destinations/:id — delete a destination ──────────
router.delete('/destinations/:id', requireAuth, async (req, res) => {
    try {
        const store = await destinationsOf(req.user.id);
        const dest = await store.get(parseInt(req.params.id));
        if (!dest || dest.user_id !== req.user.id) {
            return res.status(404).json({ error: 'Destination not found' });
        }
        if (await refuseIfOpenre(res, dest.managed_stream_id)) return;

        // Stop any active restream for this destination
        const liveStreams = await getLiveStreamsForDestination(dest, req.user.id);
        for (const stream of liveStreams) {
            restreamManager.stopRestream(stream.id, dest.id);
            chatRelayService.stopBridge(stream.id, dest.id);
        }

        await store.remove(dest);
        restreamManager.clearDestinationViewerCount(dest.id);
        res.json({ ok: true });
    } catch (err) {
        console.error('[Restream] Delete destination error:', err.message);
        res.status(failStatus(err)).json({ error: err.message || 'Failed to delete destination' });
    }
});

// ── POST /destinations/:id/start — start restream ────────────
router.post('/destinations/:id/start', requireAuth, async (req, res) => {
    // Taken as the request arrives: a Stop of this destination or the End of its stream while the lines below are
    // still reading the database cancels this start (startRestream refuses a stale ticket).
    const ticket = restreamManager.startTicket();
    try {
        const store = await destinationsOf(req.user.id);
        let dest = await store.get(parseInt(req.params.id));
        if (!dest || dest.user_id !== req.user.id) {
            return res.status(404).json({ error: 'Destination not found' });
        }
        if (await refuseIfOpenre(res, dest.managed_stream_id)) return;
        if (dest.server_url && !dest.stream_key && store.by === 'openre') {
            // A place without a key (POST /destinations): OpenRestream's start below fills it from the connected account
            // (OPENRE_ACCOUNT_KEYS), so a Start or Retry before its first fill goes through while that account still gives one.
            const accounts = require('../openre/accounts');
            if (!accounts.PLATFORMS.includes(dest.platform)) {
                return res.status(400).json({ error: 'Destination is not fully configured (missing server URL or stream key)' });
            }
            if (!await accounts.givesKey(req.user.id, dest.platform)) {
                const name = accounts.NAMES[dest.platform];
                return res.status(400).json({ error: `Paste the stream key. Or connect your ${name} account under Your accounts first: then the key comes from it by itself.`, code: 'restream.key_needed' });
            }
        } else if (!dest.server_url || !dest.stream_key) {
            return res.status(400).json({ error: 'Destination is not fully configured (missing server URL or stream key)' });
        }

        // Manual start = the streamer explicitly asking to retry. Lift any failure cooldown now,
        // regardless of whether they're live yet, so the next go-live isn't circuit-broken either.
        try { await store.clearCooldown(dest); } catch { /* */ }

        const stream = await getLiveStreamForDestination(dest, req.user.id, req.body?.streamId);
        if (!stream) {
            const message = dest.managed_stream_id
                ? 'No live stream found for this stream slot. Go live on that slot first.'
                : 'This destination has no stream slot assigned. Edit the destination and assign it to a stream slot, then go live on that slot.';
            return res.status(400).json({ error: message });
        }
        // On OpenRestream: the stream's one feed (handed over now if nothing was on) and this destination's output there.
        if (store.by === 'openre') {
            const r = await store.start(dest, stream);
            if (!r) return res.status(404).json({ error: 'Destination not found' });
            if (!r.live) return res.json({ ok: true, status: r.status, attempt: r.attempt, ...restreamManager.statusSample() });
            // OpenRestream takes no feed of this stream (RTMP or JSMPEG, not taken there yet): Live restreams it from its
            // own row, as before. One added since the move has none.
            const own = await db.getRestreamDestinationById(dest.id);
            if (!own || own.user_id !== req.user.id || !own.server_url || !own.stream_key) {
                return res.status(409).json({ error: 'This destination works with streams from your browser for now. Go live from the browser to send there.' });
            }
            dest = own;
        }

        if (stream.protocol === 'webrtc') {
            // WebRTC to RTMP requires Mediasoup SFU
            const webrtcSFU = require('./webrtc-sfu');
            if (!webrtcSFU.ready) {
                return res.status(400).json({
                    error: 'WebRTC to RTMP restreaming requires Mediasoup. Install mediasoup: npm install mediasoup',
                });
            }
        }

        const user = await db.getUserById(req.user.id);
        if (!user) {
            return res.status(400).json({ error: 'User not found' });
        }

        const streamKey = stream.managed_stream_key || user.stream_key;
        if (!streamKey) {
            return res.status(400).json({ error: 'No valid stream key found for the current live stream' });
        }

        const session = await restreamManager.startRestream(stream.id, dest, {
            protocol: stream.protocol,
            streamKey,
            forceIgnoreCooldown: true,
        }, { ticket });

        // The attempt this Start made (or joined) and the point at which it took effect: the page shows no status
        // read before it and no older attempt of this destination.
        res.json({ ok: true, status: session?.status || 'starting', attempt: session?.attempt || null, ...restreamManager.statusSample() });
    } catch (err) {
        console.error('[Restream] Start restream error:', err.message);
        res.status(500).json({ error: 'Could not start the restream. Try again or check the destination settings.' });
    } finally {
        restreamManager.releaseTicket(ticket);
    }
});

// ── POST /destinations/:id/stop — stop restream ─────────────
router.post('/destinations/:id/stop', requireAuth, async (req, res) => {
    try {
        const store = await destinationsOf(req.user.id);
        const dest = await store.get(parseInt(req.params.id));
        if (!dest || dest.user_id !== req.user.id) {
            return res.status(404).json({ error: 'Destination not found' });
        }
        if (await refuseIfOpenre(res, dest.managed_stream_id)) return;
        if (store.by === 'openre') await store.stop(dest);

        const liveStreams = await getLiveStreamsForDestination(dest, req.user.id);
        for (const stream of liveStreams) {
            restreamManager.stopRestream(stream.id, dest.id);
        }

        // The point at which the Stop took effect: a status read before it would put the stopped run back on screen.
        res.json({ ok: true, ...restreamManager.statusSample() });
    } catch (err) {
        console.error('[Restream] Stop restream error:', err.message);
        res.status(failStatus(err)).json({ error: err.message || 'Failed to stop restream' });
    }
});

// ── GET /status — combined restream status for all live streams
router.get('/status', requireAuth, async (req, res) => {
    try {
        const liveStreams = await db.getLiveStreamsByUserId(req.user.id) || [];
        const allStatuses = {};
        // Each live stream's slot, so a destination's row shows only its own slot's attempt (never one borrowed from
        // a second slot or an unbound older row), and the server's clock, so retry countdowns use the same clock.
        const slots = {};
        // Everything below is read without a pause, so this one sample orders the whole answer.
        const sample = restreamManager.statusSample();
        const store = liveStreams.length ? await destinationsOf(req.user.id) : null;
        for (const stream of liveStreams) {
            // A stream fed to OpenRestream: its outputs there, in the same words (a stream Live restreams itself: Live's).
            allStatuses[stream.id] = store.by === 'openre' && liveFeed.sessionOf(stream.id)
                ? await store.statusOf(stream).catch((err) => { console.warn('[Restream] OpenRe.Stream outputs:', err.message); return []; })
                : restreamManager.getStreamStatus(stream.id);
            slots[stream.id] = stream.managed_stream_id || null;
        }
        res.set('Cache-Control', 'no-store');
        res.json({ statuses: allStatuses, slots, serverTime: Date.now(), ...sample });
    } catch (err) {
        console.error('[Restream] Status error:', err.message);
        res.status(500).json({ error: 'Failed to get restream status' });
    }
});

// ── POST /viewer-counts — broadcaster relays platform viewer counts
// The broadcaster's browser can access Kick/Twitch APIs (not CF-blocked),
// so it polls viewer counts client-side and pushes them to the server.
router.post('/viewer-counts', requireAuth, async (req, res) => {
    try {
        const { counts } = req.body;
        if (!Array.isArray(counts)) return res.status(400).json({ error: 'counts must be an array' });
        for (const { destId, count } of counts) {
            if (!Number.isFinite(destId) || (count != null && !Number.isFinite(count))) continue;
            // Only your own destinations (yours on OpenRestream too): this feeds external viewer totals and PowerChat view counts.
            const dest = await ownOf(req.user.id, destId);
            if (!dest || (Number(dest.user_id) !== req.user.id && !can(req.user, 'staff.streams.manage'))) continue;
            restreamManager.setViewerCount(destId, count);
        }
        res.json({ ok: true });
    } catch (err) {
        res.status(500).json({ error: 'Failed to update viewer counts' });
    }
});

// ── GET /viewer-counts — cached platform viewer counts for the broadcaster
// ?managed_stream_id=N — that slot's destinations only. Without it: the slots the broadcaster
// is live on right now (each live stream counts its own slot; a slot-less stream counts the
// unbound destinations), never every destination the account owns.
router.get('/viewer-counts', requireAuth, async (req, res) => {
    try {
        const managedStreamId = req.query.managed_stream_id ? parseInt(req.query.managed_stream_id, 10) : null;
        let slots;
        if (managedStreamId) {
            const ms = await db.getManagedStreamById(managedStreamId);
            if (!ms || ms.user_id !== req.user.id) return res.status(403).json({ error: 'Not your stream slot' });
            slots = [managedStreamId];
        } else {
            slots = [...new Set((await db.getLiveStreamsByUserId(req.user.id) || []).map((s) => s.managed_stream_id || null))];
        }
        const ext = { total: 0, breakdown: [] };
        for (const slotId of slots) {
            const part = await restreamManager.getExternalViewerCountsForUser(req.user.id, slotId);
            ext.total += part.total;
            ext.breakdown.push(...part.breakdown);
        }
        res.json({ total: ext.total, breakdown: ext.breakdown });
    } catch (err) {
        res.status(500).json({ error: 'Failed to get viewer counts' });
    }
});

// ── GET /viewer-config — get safe viewer polling config for the broadcaster
router.get('/viewer-config', requireAuth, async (req, res) => {
    try {
        res.json({ config: await restreamManager.getViewerPollingConfig() });
    } catch (err) {
        res.status(500).json({ error: 'Failed to get viewer polling config' });
    }
});

// ════════════════════════════════════════════════════════════════════════
//  Platform OAuth — "Connect" flow for Twitch / YouTube / Kick
//  Lets a streamer authorize their account so ingest URL + stream key are
//  auto-filled per slot instead of hand-pasted. Kick links identity only
//  (Kick's API does not expose the RTMP key).
// ════════════════════════════════════════════════════════════════════════
const platformOAuth = require('../integrations/platform-oauth');
const config = require('../config');

const OAUTH_STATE_COOKIE = 'restream_oauth_state';
const OAUTH_PLATFORMS = ['twitch', 'youtube', 'kick'];

function oauthCookieOpts() {
    const secure = config.baseUrl.startsWith('https');
    return { httpOnly: true, sameSite: 'lax', secure, maxAge: 10 * 60 * 1000, path: '/api/restream/oauth' };
}

/** Small self-closing page that notifies the opener (popup) then closes. */

/**
 * Escape for HTML text/attribute context.
 *
 * These callback pages interpolate provider-supplied values — `error_description` comes straight
 * off req.query and is read BEFORE the OAuth state is verified, so it is reachable by anyone with
 * a link. Unescaped it was reflected XSS on our own origin, where the auth token lives in
 * localStorage.
 */
function escHtml(v) {
    return String(v == null ? '' : v)
        .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}
/**
 * Serialise for embedding inside an inline <script>.
 *
 * JSON.stringify does not escape "</script>", so a provider string containing it closed the
 * script element and everything after was parsed as markup. Escaping < and the line separators
 * makes the payload inert wherever it lands.
 */
function jsonForScript(value) {
    return JSON.stringify(value)
        .replace(/</g, '\\u003c').replace(/>/g, '\\u003e')
        .replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');
}
function oauthResultPage(payload) {
    const data = jsonForScript(payload);
    return `<!doctype html><html><head><meta charset="utf-8"><title>Connecting…</title>
<style>body{font-family:system-ui,sans-serif;background:#111;color:#eee;display:flex;align-items:center;justify-content:center;height:100vh;margin:0}
.box{text-align:center}.ok{color:#53fc18}.err{color:#ff6b6b}</style></head>
<body><div class="box"><h2 class="${payload.ok ? 'ok' : 'err'}">${payload.ok ? (payload.live_status === 'not_enabled' ? '✓ Linked' : '✓ Connected') : '✗ Connection failed'}</h2>
<p>${payload.ok ? (payload.live_status === 'not_enabled' ? escHtml(payload.notice || platformOAuth.YOUTUBE_LIVE_NOT_ENABLED_MESSAGE) : (escHtml(payload.platform) + ' account linked. You can close this window.')) : escHtml(payload.error || 'Something went wrong.')}</p></div>
<script>
(function(){
  var msg = Object.assign({ type: 'restream-oauth' }, ${data});
  // Notify the opener through every available channel — postMessage can be lost
  // when the browser severs window.opener on cross-origin navigation (COOP), so
  // BroadcastChannel + localStorage give the opener a same-origin signal too.
  try { if (window.opener) window.opener.postMessage(msg, '${config.baseUrl}'); } catch(e){}
  try { var bc = new BroadcastChannel('restream-oauth'); bc.postMessage(msg); setTimeout(function(){ try{bc.close();}catch(e){} }, 500); } catch(e){}
  try { localStorage.setItem('restream-oauth', JSON.stringify(Object.assign({ t: Date.now() }, msg))); } catch(e){}
  setTimeout(function(){ try { window.close(); } catch(e){} }, ${payload.ok ? 900 : 2500});
})();
</script></body></html>`;
}

// ── GET /oauth/status — per-platform configured + connection state for the user
router.get('/oauth/status', requireAuth, async (req, res) => {
    try {
        const platforms = (await Promise.all(OAUTH_PLATFORMS.map(async (platform) => {
            const cfg = await platformOAuth.getClientConfig(platform);
            const conn = await db.getPlatformConnection(req.user.id, platform);
            return {
                platform,
                name: platformOAuth.PLATFORMS[platform].name,
                configured: cfg.configured,
                providesKey: platformOAuth.PLATFORMS[platform].providesKey,
                connected: Boolean(conn),
                username: conn ? conn.platform_username : null,
                channel_url: conn ? conn.channel_url : null,
                live_status: conn ? (conn.live_status || null) : null,
                // Raised by each successful sign-in only: the sheet shows "signed in at …" when it goes up, never for a
                // link that was already saved (public/js/restream-link-proof.js).
                generation: conn && conn.generation != null ? Number(conn.generation) : null,
                // A link removed and made again is a new row whose generation starts again at 1: the row tells them apart.
                connection_id: conn ? Number(conn.id) : null,
                live_message: conn && conn.live_status === 'not_enabled' ? platformOAuth.YOUTUBE_LIVE_NOT_ENABLED_MESSAGE : null,
            };
        })));
        // Whom this answer is for (the caller): a page whose account changed while it was on its way never takes it
        // as the new account's starting point.
        res.json({ user_id: req.user.id, platforms });
    } catch (err) {
        res.status(500).json({ error: 'Failed to load OAuth status' });
    }
});

// ── GET /accounts — the person's Twitch, Kick and YouTube on OpenRestream (server/openre/accounts.js), for the Go live
// panel's "Your accounts". { accounts: null } while there is nothing to show (switched off there, not set up here, or
// OpenRestream did not answer): the page then draws no part at all.
router.get('/accounts', requireAuth, async (req, res) => {
    res.set('Cache-Control', 'private, no-store');
    if (req.authSource === 'api_token') return res.json({ accounts: null });
    try {
        res.json({ accounts: await require('../openre/accounts').accountsOf(req.user.id) });
    } catch (err) {
        console.warn(`[OpenRe.Stream] accounts not read for user ${req.user.id}: ${err.message}`);
        res.json({ accounts: null });
    }
});

// DELETE /accounts/:platform — Disconnect: OpenRestream forgets that account (accounts.js disconnect); { accounts, removed }.
router.delete('/accounts/:platform', requireAuth, async (req, res) => {
    res.set('Cache-Control', 'private, no-store');
    if (req.authSource === 'api_token') return res.status(403).json({ error: 'Disconnect it on the Go live page.' });
    try {
        res.json(await require('../openre/accounts').disconnect(req.user.id, req.params.platform));
    } catch (err) {
        if (err.code === 'accounts.off') return res.status(404).json({ error: err.message, code: err.code });
        console.warn(`[OpenRe.Stream] ${req.params.platform} not disconnected for user ${req.user.id}: ${err.message}`);
        res.status(502).json({ error: 'Your accounts could not be reached right now. Nothing changed. Try again soon.', code: 'accounts.away' });
    }
});

// ── GET/PUT /one-title — One title everywhere (server/openre/one-title.js), the person's own switch beside their
// accounts: { one_title: null } while it cannot be shown (off on a server, restreams not on OpenRestream), else
// { on, platforms, last, away }: what each platform said the last time. PUT { on } switches it.
router.get('/one-title', requireAuth, async (req, res) => {
    res.set('Cache-Control', 'private, no-store');
    if (req.authSource === 'api_token') return res.json({ one_title: null });
    try {
        res.json({ one_title: await require('../openre/one-title').stateOf(req.user.id) });
    } catch (err) {
        console.warn(`[OneTitle] not read for user ${req.user.id}: ${err.message}`);
        res.json({ one_title: null });
    }
});
router.put('/one-title', requireAuth, async (req, res) => {
    if (req.authSource === 'api_token') return res.status(403).json({ error: 'Switch this on the Go live page.' });
    if (!req.body || typeof req.body.on !== 'boolean') return res.status(400).json({ error: 'on is true or false' });
    try {
        res.json({ one_title: await require('../openre/one-title').setOn(req.user.id, req.body.on) });
    } catch (err) {
        if (err.code === 'one_title.off' || err.code === 'one_title.away') return res.status(503).json({ error: err.message, code: err.code });
        console.warn(`[OneTitle] not switched for user ${req.user.id}: ${err.message}`);
        res.status(500).json({ error: 'Could not save that. Try again.' });
    }
});
// PUT /one-title/category { platform, id }: one of the up to 5 categories a platform offered when it was unsure of the
// name; it goes to that platform alone (OpenRestream's category_ids). Only one it offered the person the last time.
router.put('/one-title/category', requireAuth, async (req, res) => {
    if (req.authSource === 'api_token') return res.status(403).json({ error: 'Pick it on the Go live page.' });
    const b = req.body || {};
    try {
        res.json({ one_title: await require('../openre/one-title').pick(req.user.id, b.platform, b.id) });
    } catch (err) {
        if (err.code && String(err.code).startsWith('one_title.')) return res.status(err.status || 400).json({ error: err.message, code: err.code });
        console.warn(`[OneTitle] category not picked for user ${req.user.id}: ${err.message}`);
        res.status(500).json({ error: 'Could not save that. Try again.' });
    }
});

// ── /live-post — "Post when I go live" (server/openre/live-post.js): the person's Mastodon, Bluesky and Nostr on
// OpenRestream, asked in their name. GET { live_post: null } while there is nothing to show (off there, not set up here,
// away): the page then draws no row. PUT /live-post/:place { on, words?, at_end? }; POST /live-post/nostr { bunker };
// DELETE /live-post/:place (Disconnect): the
// places as they are now, or { live_post: null, saved: true } when OpenRestream took the change but the read after it failed.
const livePostAnswer = async (req, res, run) => {
    res.set('Cache-Control', 'private, no-store');
    if (req.authSource === 'api_token') return res.status(403).json({ error: 'Change this on the site while signed in.' });
    const livePost = require('../openre/live-post');
    try {
        const answer = await run(livePost);
        // Saved there, but not read again: the change stands, and the page keeps what the person chose.
        if (answer === livePost.SAVED) return res.json({ live_post: null, saved: true });
        res.json({ live_post: answer });
    } catch (err) {
        if (err instanceof livePost.LivePostError) return res.status(err.status).json({ error: err.message, code: err.code });
        console.error('[OpenRe.Stream] live post error:', err.message);
        res.status(500).json({ error: 'That did not work. Nothing changed. Try again soon.' });
    }
};
router.get('/live-post', requireAuth, async (req, res) => {
    if (req.authSource === 'api_token') return res.set('Cache-Control', 'private, no-store').json({ live_post: null });
    await livePostAnswer(req, res, (lp) => lp.placesOf(req.user.id).catch((err) => {
        console.warn(`[OpenRe.Stream] live post not read for user ${req.user.id}: ${err.message}`);
        return null;
    }));
});
router.post('/live-post/nostr', requireAuth, (req, res) => livePostAnswer(req, res, (lp) => lp.nostr(req.user.id, req.body && req.body.bunker)));
router.put('/live-post/:place', requireAuth, (req, res) => livePostAnswer(req, res, (lp) => lp.set(req.user.id, req.params.place, req.body || {})));
router.delete('/live-post/:place', requireAuth, (req, res) => livePostAnswer(req, res, (lp) => lp.remove(req.user.id, req.params.place)));

// ── /chat-places — "Also in" under One chat everywhere (server/openre/chat-places.js): a Discord channel or a Telegram
// group of the person's own slot, on OpenRestream in their name. GET ?managed_stream_id=N → { chat_places: null | { places } };
// POST { managed_stream_id, platform, secret, room? } → 201 { place }; PATCH /:id { on?, secret?, room? }; DELETE /:id;
// POST /:id/test → { ok, said, place }. Never with an API token. The pasted secret goes on once: nothing here keeps it,
// answers it or logs it (the log line below names the person only).
const chatPlacesAnswer = async (req, res, run, status = 200) => {
    res.set('Cache-Control', 'private, no-store');
    if (req.authSource === 'api_token') return res.status(403).json({ error: 'Change this on the Go live page while signed in.' });
    const places = require('../openre/chat-places');
    try {
        res.status(status).json(await run(places));
    } catch (err) {
        if (err instanceof places.ChatPlaceError) return res.status(err.status).json({ error: err.message, code: err.code });
        console.error(`[OpenRe.Stream] chat places: a call failed for user ${req.user.id}`);
        res.status(500).json({ error: 'That did not work. Nothing changed. Try again soon.' });
    }
};
const slotOf = (v) => parseInt(v, 10);
router.get('/chat-places', requireAuth, (req, res) => chatPlacesAnswer(req, res, async (cp) => ({
    chat_places: await cp.placesOf(req.user.id, slotOf(req.query.managed_stream_id)).catch(() => null) })));
router.post('/chat-places', requireAuth, (req, res) => chatPlacesAnswer(req, res, (cp) => cp.add(req.user.id, slotOf(req.body && req.body.managed_stream_id), req.body || {}), 201));
router.patch('/chat-places/:id', requireAuth, (req, res) => chatPlacesAnswer(req, res, (cp) => cp.change(req.user.id, req.params.id, req.body || {})));
router.delete('/chat-places/:id', requireAuth, (req, res) => chatPlacesAnswer(req, res, (cp) => cp.remove(req.user.id, req.params.id)));
router.post('/chat-places/:id/test', requireAuth, (req, res) => chatPlacesAnswer(req, res, (cp) => cp.test(req.user.id, req.params.id)));

// ── /always-on — Always on (server/openre/always-on.js, LIVE_RERUNS): while the person is not live their slot plays
// recordings they chose, marked Rerun. GET ?managed_stream_id=N → { always_on: null | view }; PUT { managed_stream_id,
// on, recordings, hours, time_zone } → { always_on: view }. Their own slot only, never with an API token.
const alwaysOnAnswer = async (req, res, run) => {
    res.set('Cache-Control', 'private, no-store');
    if (req.authSource === 'api_token') return res.status(403).json({ error: 'Change this on the Go live page while signed in.' });
    const alwaysOn = require('../openre/always-on');
    try {
        res.json({ always_on: await run(alwaysOn) });
    } catch (err) {
        if (err instanceof alwaysOn.AlwaysOnError) return res.status(err.status).json({ error: err.message, code: err.code });
        console.error(`[OpenRe.Stream] always on: a call failed for user ${req.user.id}: ${err.message}`);
        res.status(500).json({ error: 'That did not work. Nothing changed. Try again soon.' });
    }
};
router.get('/always-on', requireAuth, (req, res) => alwaysOnAnswer(req, res, (a) => a.read(req.user.id, slotOf(req.query.managed_stream_id))));
router.put('/always-on', requireAuth, (req, res) => alwaysOnAnswer(req, res, (a) => a.save(req.user.id, slotOf(req.body && req.body.managed_stream_id), req.body || {})));

// ── GET /oauth/:platform/start — begin authorization (opened in a popup)
router.get('/oauth/:platform/start', requireAuth, async (req, res) => {
    const { platform } = req.params;
    if (!OAUTH_PLATFORMS.includes(platform)) return res.status(400).send('Unknown platform');
    try {
        const managedStreamId = req.query.managed_stream_id ? parseInt(req.query.managed_stream_id, 10) : null;
        // ?scope= asks for one of EXTRA_SCOPES (a field switched on); a link again keeps the extra ones already given.
        const extra = platformOAuth.EXTRA_SCOPES[platform] || [];
        const had = await db.getPlatformConnection(req.user.id, platform);
        const extraScopes = extra.filter(x => String(req.query.scope || '').split(/[\s,]+/).includes(x)
            || require('../profiles-elsewhere/linked').hasScope(had, x));
        const { url, stateToken } = await platformOAuth.buildAuthorize(platform, { userId: req.user.id, managedStreamId, extraScopes });
        res.cookie(OAUTH_STATE_COOKIE, stateToken, oauthCookieOpts());
        res.redirect(url);
    } catch (err) {
        res.status(400).send(oauthResultPage({ ok: false, platform, error: err.message }));
    }
});

/**
 * What a provider's refusal means for the person connecting. A redirect mismatch (Twitch "redirect_mismatch", or a
 * description saying the redirect URI does not match) is the developer app's redirect list, not anything they did:
 * the owner tried to connect Twitch four times on 10-16 and saw only "The provided redirect_uri does not match".
 */
function errorText(value) {
    if (value == null) return '';
    if (typeof value === 'object') return String(value.message || value.error || '');
    return String(value);
}
function plainProviderError(text) {
    const raw = errorText(text).trim();
    // getJson/postForm prefix the provider's words with the API URL and HTTP status; show the person the words.
    return raw.replace(/^https?:\/\/\S+\s+returned\s+\d{3}:\s*/i, '').replace(/^videoStreams?\.insert\s+returned\s+\d{3}:\s*/i, '').trim() || raw;
}
function oauthErrorText(platform, err, description) {
    const name = (platformOAuth.PLATFORMS[platform] && platformOAuth.PLATFORMS[platform].name) || String(platform).charAt(0).toUpperCase() + String(platform).slice(1);
    // Classify the intact provider error (Google's structured reason) once, before its message is stripped to words:
    // a stringified permission block must never be re-labelled as "live streaming not enabled".
    if (description && typeof description === 'object' && platformOAuth.isYouTubeLiveNotEnabledError(description)) {
        return platformOAuth.YOUTUBE_LIVE_NOT_ENABLED_MESSAGE;
    }
    const clean = plainProviderError(description || err);
    if (/redirect/i.test(String(err || '')) || /redirect[_ ]?ur[il]/i.test(errorText(description))) {
        return `${name} refused the sign-in because this site's address is not on its app's list. In the ${name} developer console, add ${platformOAuth.redirectUri(platform)} as an OAuth redirect URL for the app whose client ID is set in Admin, under Integrations, then connect again. Until then, paste the stream key into the destination by hand.`;
    }
    return clean;
}

// ── GET /oauth/:platform/callback — exchange code, save connection + destination
router.get('/oauth/:platform/callback', async (req, res) => {
    const { platform } = req.params;
    const send = (payload) => res.set('Content-Type', 'text/html').send(oauthResultPage(payload));
    if (!OAUTH_PLATFORMS.includes(platform)) return send({ ok: false, platform, error: 'Unknown platform' });

    try {
        const { code, state, error: oauthErr, error_description } = req.query;
        if (oauthErr) {
            console.warn(`[Restream OAuth] ${platform} provider error: ${oauthErr} — ${error_description || ''} | our redirect_uri=${platformOAuth.redirectUri(platform)}`);
            return send({ ok: false, platform, error: oauthErrorText(platform, oauthErr, error_description) });
        }
        if (!code || !state) return send({ ok: false, platform, error: 'Missing authorization code' });

        const stateData = platformOAuth.verifyState(req.cookies?.[OAUTH_STATE_COOKIE]);
        res.clearCookie(OAUTH_STATE_COOKIE, { path: '/api/restream/oauth' });
        if (!stateData || stateData.platform !== platform || stateData.nonce !== state) {
            return send({ ok: false, platform, error: 'Invalid or expired authorization state. Please try again.' });
        }

        const userId = stateData.userId;
        const tokens = await platformOAuth.exchangeCode(platform, code, stateData.codeVerifier);
        if (!tokens.accessToken) return send({ ok: false, platform, error: 'Failed to obtain access token' });

        const info = await platformOAuth.fetchConnection(platform, tokens.accessToken);
        const liveStatus = info.live_status || null;

        const conn = await db.upsertPlatformConnection(userId, platform, {
            platform_user_id: info.platform_user_id,
            platform_username: info.platform_username,
            channel_url: info.channel_url,
            access_token: tokens.accessToken,
            refresh_token: tokens.refreshToken,
            token_expires_at: tokens.expiresAt,
            scope: tokens.scope,
            live_status: liveStatus,
        });

        // Provision / update the restream destination for the target slot.
        // managed_stream_id arrives from the query at /start and rides along in the signed state,
        // so it is authentic but not authorised — the signature proves we issued it, not that the
        // slot belongs to this account. Without the ownership check a user could start the flow
        // against someone else's slot id and have a destination provisioned onto their stream.
        let managedStreamId = stateData.managedStreamId || null;
        if (managedStreamId) {
            const slot = await db.getManagedStreamById(managedStreamId);
            if (!slot || slot.user_id !== userId) {
                console.warn(`[Restream OAuth] ${platform}: user ${userId} tried to provision onto slot ${managedStreamId}`);
                managedStreamId = null;       // link the account, but touch nobody else's slot
            }
        }
        let destProvisioned = false;
        const store = await destinationsOf(userId);
        if (managedStreamId) try {
            const existing = (await store.ofSlot(managedStreamId))
                .find((d) => d.platform === platform);
            // A destination the person entered by hand belongs to them: linking an account never pairs its key
            // with the platform's default ingest URL or takes it over. Only destinations this link owns change.
            const manual = existing && existing.connection_id == null;
            if (!manual) {
                const destFields = {
                    name: info.platform_username || platformOAuth.PLATFORMS[platform].name,
                    channel_url: info.channel_url || null,
                    connection_id: conn.id,
                };
                // A pending account (no stream key yet) keeps its old/linked ingest fields; only a key fills the URL.
                if (info.stream_key) {
                    if (info.server_url) {
                        const v = validateIngestUrl(info.server_url);
                        if (v.ok) destFields.server_url = v.value;
                        else console.warn(`[Restream OAuth] ${platform} returned an ingest URL we will not use: ${v.error}`);
                    }
                    destFields.stream_key = info.stream_key;
                }
                if (existing) {
                    await store.update(existing, destFields);
                    // A link again may carry the permission Keep title asked for: the next title says how it went.
                    await store.setPageError(existing, null);
                } else {
                    await store.create(userId, {
                        managed_stream_id: managedStreamId,
                        platform,
                        enabled: 1,
                        auto_start: 0,
                        // OpenRestream keeps no destination without an address: the platform's own until a key fills it.
                        ...(store.by === 'openre' && PLATFORM_PRESETS[platform].defaultServerUrl ? { server_url: PLATFORM_PRESETS[platform].defaultServerUrl } : {}),
                        ...destFields,
                    });
                }
                destProvisioned = true;
            }
        } catch (err) {
            // The account is linked either way; on OpenRestream a destination it would not take is added by hand.
            if (store.by !== 'openre') throw err;
            console.warn(`[Restream OAuth] ${platform}: OpenRe.Stream kept no destination for slot ${managedStreamId}: ${err.message}`);
        }

        return send({
            ok: true,
            linked: true,
            platform,
            username: info.platform_username,
            // Proof that this sign-in came back: the generation it wrote, and when.
            generation: conn && conn.generation != null ? Number(conn.generation) : null,
            connection_id: conn ? Number(conn.id) : null,
            linked_at: new Date().toISOString(),
            needsManualKey: info.needsManualKey,
            live_status: liveStatus,
            ...(liveStatus === 'not_enabled' ? { notice: platformOAuth.YOUTUBE_LIVE_NOT_ENABLED_MESSAGE } : {}),
            destProvisioned,
            managedStreamId,
        });
    } catch (err) {
        console.error('[Restream OAuth] callback error:', err.message);
        return send({ ok: false, platform, error: oauthErrorText(platform, err && err.code, err) });
    }
});

// ── POST /oauth/:platform/retry — fetch the stream key again with the saved link (no new login)
router.post('/oauth/:platform/retry', requireAuth, async (req, res) => {
    const { platform } = req.params;
    if (!OAUTH_PLATFORMS.includes(platform)) return res.status(400).json({ error: 'Unknown platform' });
    const name = platformOAuth.PLATFORMS[platform].name;
    try {
        const conn = await db.getPlatformConnection(req.user.id, platform);
        if (!conn) return res.status(404).json({ error: `Sign in with ${name} first to link it` });
        // Validate the chosen linked destination before asking the provider: a manual/other-slot row never causes
        // a Google request (or toggles channel eligibility).
        const requestedDest = (req.body && (req.body.destination_id ?? req.body.destId))
            ?? (req.query && req.query.destination_id) ?? null;
        const destId = requestedDest != null && requestedDest !== '' ? Number(requestedDest) : null;
        if (destId == null || !Number.isFinite(destId)) {
            return res.status(422).json({ error: `Pick the linked ${name} destination to update`, live_status: conn.live_status || null });
        }
        const store = await destinationsOf(req.user.id);
        const dest = await store.get(destId);
        if (!dest || Number(dest.user_id) !== Number(req.user.id) || dest.platform !== platform
            || dest.connection_id == null || Number(dest.connection_id) !== Number(conn.id)) {
            return res.status(422).json({ error: `That destination is not linked to this ${name} account`, live_status: conn.live_status || null });
        }
        const token = await platformOAuth.getValidAccessToken(conn);
        if (!token) {
            const fresh = await db.getPlatformConnection(req.user.id, platform);
            if (!fresh || Number(fresh.generation) !== Number(conn.generation)) {
                return res.status(409).json({ error: `The ${name} account was reconnected while fetching the key — press Retry again`, code: 'restream.oauth.changed' });
            }
            return res.status(401).json({ error: `${name} sign-in expired — sign in again to relink` });
        }
        let ingest = null, liveStatus = null, notice = null;
        if (platform === 'youtube') {
            try {
                ingest = await platformOAuth.fetchYouTubeLiveIngest(token, {
                    beforeWrite: async () => {
                        const current = await db.getPlatformConnection(req.user.id, platform);
                        if (!current || Number(current.id) !== Number(conn.id)
                            || Number(current.generation) !== Number(conn.generation)
                            || String(current.platform_user_id || '') !== String(conn.platform_user_id || '')) {
                            const e = new Error(`The ${name} account or destination changed while fetching the key — press Retry again`);
                            e.code = 'restream_changed';
                            throw e;
                        }
                    },
                });
            } catch (err) {
                if (!platformOAuth.isYouTubeLiveNotEnabledError(err)) throw err;
                liveStatus = 'not_enabled';
                notice = platformOAuth.YOUTUBE_LIVE_NOT_ENABLED_MESSAGE;
            }
        } else {
            ingest = await platformOAuth.resolveIngestForConnection(conn, { title: 'OpenVibe.Live' });
            if (!ingest || !ingest.stream_key) return res.status(422).json({ error: `${name} did not return a stream key for this account` });
        }
        if (!ingest || !ingest.stream_key) {
            const marked = await db.updatePlatformConnectionLiveStatusIfChannel(conn.id, 'not_enabled', conn.platform_user_id, conn.generation);
            if (!marked) return res.status(409).json({ error: `The ${name} account was reconnected while fetching the key — press Retry again`, code: 'restream.oauth.changed' });
            return res.json({ ok: false, linked: true, live_status: 'not_enabled', notice, updated: 0, destination_id: dest.id });
        }
        // Only the destination the person chose (the linked one on that slot) is refreshed. Manual entries,
        // destinations on other slots and other accounts' rows are never touched. The pending mark stays until
        // the chosen destination passes the normal ingest validation and is actually saved.
        const checkedUrl = ingest.server_url ? validateIngestUrl(ingest.server_url) : { ok: false, error: 'missing ingest URL' };
        if (!checkedUrl.ok) {
            return res.status(422).json({ error: `${name} returned an ingest URL we will not use: ${checkedUrl.error}`, live_status: conn.live_status || null });
        }
        // The channel and the destination both have to be the ones captured before asking the provider: a reconnect
        // to another channel (same connection row id) or an edit of the destination while the request was in flight
        // must not receive the old channel's key or lose its state. Both writes commit together or neither does.
        try {
            await db.tx(async () => {
                const stillSameChannel = await db.updatePlatformConnectionLiveStatusIfChannel(conn.id, null, conn.platform_user_id, conn.generation);
                if (!stillSameChannel) { const e = new Error('channel changed'); e.code = 'restream_changed'; throw e; }
                const fields = { server_url: checkedUrl.value, stream_key: ingest.stream_key, connection_id: conn.id };
                // OpenRestream gives a key back as its last four only.
                const saved = store.by === 'openre' ? await store.update(dest, fields)
                    : await db.updateRestreamDestination(dest.id, fields, dest.revision != null ? Number(dest.revision) : 1);
                if (!saved || saved.stream_key !== (store.by === 'openre' ? ingest.stream_key.slice(-4) : ingest.stream_key)) { const e = new Error('destination changed'); e.code = 'restream_changed'; throw e; }
            });
        } catch (err) {
            if (err && err.code === 'restream_changed') {
                return res.status(409).json({ error: `The ${name} account or destination changed while fetching the key — press Retry again`, code: 'restream.oauth.changed' });
            }
            throw err;
        }
        // Channel eligibility is one thing (Google answered with a key: the channel is enabled) and each linked
        // slot's key state is another (destination.has_key); another slot still missing its key never keeps
        // "live streaming isn't enabled" showing for an enabled channel.
        return res.json({ ok: true, linked: true, live_status: null, updated: 1, destination_id: dest.id });
    } catch (err) {
        if (err && err.code === 'restream_changed') {
            return res.status(409).json({ error: err.message || `The ${name} account or destination changed while fetching the key — press Retry again`, code: 'restream.oauth.changed' });
        }
        console.error(`[Restream OAuth] ${platform} retry error:`, err.message);
        return res.status(502).json({ error: oauthErrorText(platform, err && err.code, err) });
    }
});

// ── DELETE /oauth/:platform/connection — unlink a platform account
router.delete('/oauth/:platform/connection', requireAuth, async (req, res) => {
    const { platform } = req.params;
    if (!OAUTH_PLATFORMS.includes(platform)) return res.status(400).json({ error: 'Unknown platform' });
    try {
        await db.deletePlatformConnection(req.user.id, platform);
        res.json({ ok: true });
    } catch (err) {
        res.status(500).json({ error: 'Failed to disconnect' });
    }
});

module.exports = router;
module.exports.oauthErrorText = oauthErrorText;
