/**
 * OpenVibe.Live — Streaming & Channel API Routes
 * 
 * Channels (permanent, static URL per user):
 * GET    /api/streams/channel/:username  - Get channel + live stream
 * PUT    /api/streams/channel            - Update own channel
 * 
 * Managed Streams (persistent per-account stream definitions):
 * GET    /api/streams/managed            - List own managed streams
 * POST   /api/streams/managed            - Create a managed stream
 * PUT    /api/streams/managed/:id        - Update a managed stream
 * DELETE /api/streams/managed/:id        - Delete a managed stream
 * 
 * Streams (sessions on a managed stream):
 * GET    /api/streams                    - List live streams (?tag=… on own+AI tags, up to 10, ?category=)
 * GET    /api/streams/tags               - List the filterable tags in use (live/recent counts, source)
 * GET    /api/streams/recent             - List recently ended streams
 * GET    /api/streams/:id                - Get stream details
 * POST   /api/streams                    - Go live (creates session on managed stream)
 * PUT    /api/streams/:id                - Update stream info
 * DELETE /api/streams/:id                - End a stream
 * GET    /api/streams/:id/endpoint       - Get streaming endpoint info
 * POST   /api/streams/:id/follow         - Follow/unfollow streamer
 */
const express = require('express');
const { takeViews, viewTotal, publicCounts } = require('../media-proxy/views-shape');
const db = require('../db/database');
const contentLabels = require('../labels');
const { can, isOwner: isSiteOwner } = require('../auth/permissions');
const config = require('../config');
const { requireAuth, requireStreamer, optionalAuth } = require('../auth/auth');
const jsmpegRelay = require('./jsmpeg-relay');
const streamOffers = require('./offers');
const webrtcSFU = require('./webrtc-sfu');
const attachPlaybackOffers = streamOffers.createPlaybackProjection({ db, sfu: webrtcSFU, contracts: require('openvibe-contracts') });
const { viewerPlaces } = require('./viewer-places');
const recorder = require('./recorder');
const utcTimeline = require('../media-proxy/utc-timeline');
const openreAuthority = require('../openre/authority');
const openreMirror = require('../openre/mirror');
const { unlistedStreamClosed, STREAM_GATE_SQL } = require('./stream-gate');
const broadcastEvents = require('./broadcast-events');
const streamHealth = require('./stream-health');

const VIEW_COUNTS_WAIT_MS = 150;
/** Optional view counts: wait at most ms (plus a hair for the client timeout), then carry on without them. */
function _boundedCounts(tasks, ms = VIEW_COUNTS_WAIT_MS) {
    return new Promise((resolve) => {
        let settled = false;
        const done = (value) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            resolve(value);
        };
        const timer = setTimeout(() => done([]), ms + 25);
        Promise.all((tasks || []).map((task) => Promise.resolve(task).catch(() => null)))
            .then((results) => done(results), () => done([]));
    });
}

/** A live WebRTC stream's playback: Live's own room, or the OpenRestream session it mirrors (its viewer signaling). */
async function webrtcEndpoint(streamId) {
    const signalingUrl = await openreMirror.signalingFor(streamId).catch(() => null);
    return signalingUrl ? { roomId: `stream-${streamId}`, signalingUrl } : { roomId: `stream-${streamId}` };
}
const i18n = require('../i18n/translate');
const chatRelayService = require('../integrations/chat-relay-service');
const { TAG_FILTER_RE, streamTagSources } = require('./tags');
// The six chat tables are OpenVibe.Chat's (roadmap T3); the few reads here go through its client.
const moderation = require('../chat/moderation-client');
// Only these two moderation settings are public, on both channel reads.
function publicChatLimits(settings = {}) {
    return {
        max_message_length: Math.max(1, Number(settings.max_message_length) || 500),
        tts_max_length: Math.max(10, Number(settings.tts_max_length) || 200),
    };
}

const chatReads = require('../chat/chat-reads');
// Stream voice channels are OpenVibe.Chat's: Live tells it when a stream's call starts or ends.
const callsAuthority = require('./calls-authority');
const { sanitizeOfflineHtml, sanitizeOfflineCss } = require('./offline-html-sanitize');
const multer = require('multer');
const path = require('path');
const fs = require('fs');
const { spawn } = require('child_process');
let sharp; try { sharp = require('sharp'); } catch { /* optional */ }

// Offline-screen asset storage + upload/transcode
const OFFLINE_DIR = require('../paths').dir('OFFLINE_SCREEN_PATH', 'offline');
try { fs.mkdirSync(OFFLINE_DIR, { recursive: true }); } catch { /* exists */ }
const offlineUpload = multer({
    storage: multer.diskStorage({
        destination: (req, file, cb) => cb(null, OFFLINE_DIR),
        filename: (req, file, cb) => cb(null, `tmp-${req.user?.id || 0}-${Math.random().toString(16).slice(2)}`),
    }),
    limits: { fileSize: 80 * 1024 * 1024 }, // 80MB
});
// Transcode any uploaded video/gif to an optimized, muted, looping WebM.
// One encode at a time site-wide, at low CPU priority: any signed-in user can upload, and a VP8 encode
// of up to three minutes per upload competed with live ingest and chat for the same four cores.
const _offlineEncodes = require('../utils/limit')('offline-encode', 1);
function transcodeOfflineWebm(input, output) {
    return _offlineEncodes.run(() => _transcodeOfflineWebm(input, output), { maxQueue: 6 });
}
function _transcodeOfflineWebm(input, output) {
    return new Promise((resolve, reject) => {
        const args = ['-n', '15', 'ffmpeg', '-y', '-i', input,
            '-c:v', 'libvpx', '-b:v', '1200k', '-crf', '24', '-deadline', 'good', '-cpu-used', '2',
            '-vf', "scale='min(1280,iw)':-2", '-an', '-f', 'webm', output];
        const p = spawn('nice', args);
        let err = '';
        p.stderr.on('data', d => { err += d; if (err.length > 4000) err = err.slice(-4000); });
        const to = setTimeout(() => { try { p.kill('SIGKILL'); } catch {} reject(new Error('transcode timeout')); }, 180000);
        p.on('error', e => { clearTimeout(to); reject(e); });
        p.on('close', code => { clearTimeout(to); code === 0 ? resolve() : reject(new Error(`ffmpeg exit ${code}: ${err.slice(-200)}`)); });
    });
}
const { pushNotification, actorInfo } = require('../utils/notify');

const router = express.Router();
const ALLOWED_PROTOCOLS = new Set(['jsmpeg', 'webrtc', 'rtmp']);
const ALLOWED_VISIBILITY = new Set(['public', 'unlisted', 'private']);
const ALLOWED_CALL_MODES = new Set(['mic', 'mic+cam', 'cam+mic']);
const MAX_TITLE_LENGTH = 140;
const MAX_DESCRIPTION_LENGTH = 2000;
const MAX_CATEGORY_LENGTH = 60;
const MAX_TAGS = 10;
const MAX_TAG_LENGTH = 32;
const MAX_PANELS_LENGTH = 20000;

// ── Go-Live Notification Push ────────────────────────────────
const { pushBulkNotification } = require('../utils/notify');
const { publicManagedStream, publicChannel, publicStream } = require('../web/serializers');

/**
 * Staff may moderate someone else's stream or slot (edit, end, delete, read status) but never the site
 * owner's, and never act AS its streamer: reading or regenerating a stream key, the ingest endpoint,
 * going live on a slot, heartbeats, call settings and WHIP publishing stay with the streamer alone.
 */
async function staffMayModerate(actor, ownerUserId) {
    if (!can(actor, 'staff.streams.manage')) return false;
    const target = await db.getUserById(ownerUserId);
    return !(target && target.is_owner);
}



/**
 * Followers hear about a go-live from openvibe.network: Live publishes live.stream.started (server/events/
 * stream-events.js, with the streams row), and Network's consumer sends the inbox, push, email and Discord alerts
 * (compatibility register C-85). Live makes no direct call.
 */
const cache = require('openvibe-shared/cache-policy');

// The PIPs a player draws over a live stream (stream_pips): every one its slot lists, each live or not (public/js/
// stream-pip.js shows the live ones and picks up one that goes live), and the first live one as pip_overlay, the shape
// the N-1 player reads. `own`: the reader is the streamer or staff (ownsStream), who also get the streamer's own unlisted
// slot over a listed one; nobody else learns its name (db.getPipsForManagedStream).
const ownsStream = (req, userId) => !!(req && req.user && (Number(req.user.id) === Number(userId) || require('../auth/permissions').isStaff(req.user)));
async function attachPips(stream, { own = false } = {}) {
    const pips = stream && stream.managed_stream_id ? await db.getPipsForManagedStream(stream.managed_stream_id, { own }) : [];
    stream.pip_overlays = pips;
    const first = pips.find((p) => p.live);
    stream.pip_overlay = first ? { source_msid: first.source_msid, title: first.title, slug: first.slug, stream_id: first.stream_id, live: true, defaults: first.defaults } : null;
    return stream;
}

function hasOwn(obj, key) {
    return Object.prototype.hasOwnProperty.call(obj || {}, key);
}

function cleanText(value, { maxLength, allowEmpty = false } = {}) {
    if (value === undefined) return undefined;
    if (typeof value !== 'string') return null;
    const cleaned = value.replace(/\s+/g, ' ').trim();
    if (!cleaned) return allowEmpty ? '' : null;
    return cleaned.slice(0, maxLength);
}

function cleanProtocol(value) {
    if (value === undefined) return undefined;
    if (typeof value !== 'string') return null;
    const cleaned = value.trim().toLowerCase();
    return ALLOWED_PROTOCOLS.has(cleaned) ? cleaned : null;
}

function cleanVisibility(value) {
    if (value === undefined) return undefined;
    if (typeof value !== 'string') return null;
    const cleaned = value.trim().toLowerCase();
    return ALLOWED_VISIBILITY.has(cleaned) ? cleaned : null;
}

function cleanCallMode(value) {
    if (value === undefined) return undefined;
    if (value === null || value === '') return null;
    if (typeof value !== 'string') return null;
    const cleaned = value.trim().toLowerCase();
    return ALLOWED_CALL_MODES.has(cleaned) ? cleaned : null;
}

function cleanTags(tags) {
    if (tags === undefined) return undefined;
    if (!Array.isArray(tags)) return null;
    const cleaned = [];
    const seen = new Set();
    for (const tag of tags) {
        if (typeof tag !== 'string') continue;
        const normalized = tag.replace(/\s+/g, ' ').trim().toLowerCase();
        if (!normalized || normalized.length > MAX_TAG_LENGTH || seen.has(normalized)) continue;
        seen.add(normalized);
        cleaned.push(normalized);
        if (cleaned.length >= MAX_TAGS) break;
    }
    return cleaned;
}

/**
 * Parse ?tag= for GET /api/streams: each value is lowercased, whitespace-collapsed and must match
 * TAG_FILTER_RE; up to MAX_TAGS values, all of them required to be valid. → [] when absent, null when
 * invalid (the route answers 400).
 */
function parseTagFilter(value) {
    if (value === undefined) return [];
    const values = Array.isArray(value) ? value : [value];
    if (values.length > MAX_TAGS) return null;
    const tags = new Set();
    for (const item of values) {
        if (typeof item !== 'string') return null;
        const tag = item.replace(/\s+/g, ' ').trim().toLowerCase();
        if (!TAG_FILTER_RE.test(tag)) return null;
        tags.add(tag);
    }
    return [...tags];
}

/**
 * Parse ?category= for GET /api/streams: one category, trimmed and case-folded to match the (lowercase)
 * taxonomy the API returns. → undefined when absent, null when invalid.
 */
function parseCategoryFilter(value) {
    if (value === undefined) return undefined;
    if (typeof value !== 'string') return null;
    const category = value.replace(/\s+/g, ' ').trim().toLowerCase();
    if (!category || category.length > MAX_CATEGORY_LENGTH) return null;
    return category;
}

/** The social links an About editor sees after saving (server/social/links.js), for the response. */
async function aboutSocials(channel) {
    if (!channel) return { social_links: [] };
    const s = await require('../social/links').channelSocialLinks(channel, db, { owner: true });
    return { social_links: s.links, social_links_editor: { connected: s.connected, restreams_without_link: s.restreams_without_link, hidden_auto: s.hidden_auto } };
}

function cleanPanels(panels) {
    if (panels === undefined) return undefined;
    if (typeof panels === 'string') {
        return panels.length <= MAX_PANELS_LENGTH ? panels : null;
    }
    try {
        const serialized = JSON.stringify(panels ?? []);
        return serialized.length <= MAX_PANELS_LENGTH ? serialized : null;
    } catch {
        return null;
    }
}

function cleanBooleanFlag(value) {
    return value === true || value === 1 || value === '1' || value === 'true';
}

function resolveWhipUrlBase(config, req) {
    const requestHostOrigin = `${req.protocol}://${req.get('host')}`;
    const fallbackUrl = config.webrtc?.publicUrl || requestHostOrigin;
    let whipUrlBase = fallbackUrl;
    let whipUrlSource = config.webrtc?.publicUrl ? 'webrtc_public_url' : 'request_host';
    let whipUrlWarning;

    if (config.whip?.publicUrl && config.whip?.enabled) {
        whipUrlBase = config.whip.publicUrl;
        whipUrlSource = 'whip_public_url';
        try {
            const baseHost = new URL(config.baseUrl).hostname;
            const whipHost = new URL(whipUrlBase).hostname;
            if (whipHost !== baseHost && config.nodeEnv !== 'development') {
                whipUrlWarning = 'Dedicated WHIP hostname differs from BASE_URL host. Ensure DNS/vhost/TLS are configured for this host before using it.';
            }
        } catch {
            // invalid URL parsing should not block endpoint generation
        }
    } else if (config.whip?.publicUrl && !config.whip?.enabled) {
        whipUrlWarning = 'Dedicated WHIP hostname is configured but not enabled. Falling back to the safe public WebRTC origin.';
    }

    return { whipUrlBase, whipUrlSource, whipUrlWarning };
}

// ── Get Channel by Username ──────────────────────────────────
/**
 * A live stream's counts by place (viewer-places.js): the slot's restream platforms (Twitch, Kick, YouTube, custom
 * RTMP) and the player sockets for OpenVibe's own. The channel page and the viewer count overlay (/obs/viewers, 12-16)
 * read the same numbers.
 */
async function liveCounts(ls) { return await require('./viewer-totals').liveCounts(ls); }

router.get('/channel/by-subject/:subject_id', optionalAuth, channelPage);
router.get('/channel/:username', optionalAuth, channelPage);
async function channelPage(req, res) {
    try {
        res.set('Cache-Control', 'private, no-store');
        const handles = require('../auth/usernames');
        const sid = req.params.subject_id;
        const authoritative = !!sid || process.env.LIVE_NETWORK_HANDLES === '1';
        const person = sid ? await handles.bySubject(sid)
            : authoritative ? await handles.activeUser(req.params.username) : null;
        if (authoritative && !person) return res.status(404).json({ error: 'Channel not found' });
        const load = () => person ? db.getPublicChannelByUserId(person.id) : db.getChannelByUsername(req.params.username);
        let channel = await load();
        if (!channel) {
            const user = person || await db.getUserByUsername(req.params.username);
            if (!user) return res.status(404).json({ error: 'Channel not found' });
            await db.ensureChannel(user.id);
            channel = await load();
            if (!channel) return res.status(404).json({ error: 'Channel not found' });
        }
        channel.subject_id = channel.subject = await require('../auth/identity-sync').subjectOf(channel.user_id);
        if (sid && channel.subject_id !== sid) return res.status(404).json({ error: 'Channel not found' });

        // Get live streams (may be multiple with different protocols). An unlisted one (migration 0078) is there only for
        // the address that names its slot (by its name once it has one), and for the streamer's own studio (?mine=1).
        const slotRef = String(req.query.slot || req.query.vodManagedStreamId || req.query.vodManagedStreamSlug || '').slice(0, 80);
        const ownRead = !!req.user && Number(req.user.id) === Number(channel.user_id);
        const ownAsk = req.query.mine === '1' && ownRead;
        const liveStreams = await db.getChannelLiveStreams(channel.user_id, { slot: slotRef, all: ownAsk, owner: ownRead });
        // The live card's hover preview: Media's DVR playlist of the recording in progress (media-proxy/live-preview.js).
        require('../media-proxy/live-preview').attach(liveStreams);
        require('./live-thumb-cadence').markListed(liveStreams.map((x) => x.id));
        for (const liveStream of liveStreams) {
            // Use managed stream key from the JOIN, else fall back to user key
            const lsKey = liveStream.managed_stream_key
                || (await db.getUserById(liveStream.user_id))?.stream_key;
            // Preserve the endpoint today's player reads; the new playback descriptor is gated separately.
            const endpoint = await streamOffers.endpointFor(liveStream, { key: lsKey, jsmpegRelay, webrtcEndpoint, jsmpegPublicUrl: config.jsmpeg.publicUrl });
            if (endpoint !== undefined) liveStream.endpoint = endpoint;
            // Its streamer's (or staff's) way into a JSMPEG picture no slot name opens: the relay's host gets no cookie.
            await require('./jsmpeg-view-ticket').attach(liveStream, req, res);
            // Whether this live slot is being recorded server-side — if so, the client can
            // cut clips on the SERVER (no CPU-heavy client-side MediaRecorder buffer).
            try { liveStream.server_clip = recorder.canServerClip(liveStream.id); } catch { liveStream.server_clip = false; }
            await attachPips(liveStream, { own: ownsStream(req, liveStream.user_id) });
            delete liveStream.stream_key;
            delete liveStream.managed_stream_key;
        }
        await attachPlaybackOffers(liveStreams, { baseUrl: config.baseUrl });
        // captions: true while the stream's words are captioned: an HLS, FLV or JSMPEG player opens its captions socket.
        await require('../ai/encoder-captions').markShown(liveStreams);
        // The one view store's numbers for the live cards (Media, GET /api/v1/views/counts); a watcher sees a
        // card even when Media is down, so a failure is an absent count, never an error.
        try {
            const viewCounts = await require('../media-client').viewCounts(liveStreams.map((x) => ({ service: 'live', kind: 'stream', id: String(x.id) })));
            for (const liveStream of liveStreams) liveStream.counts = viewCounts[`live:stream:${liveStream.id}`] || null;
        } catch { /* a card without a count */ }

        // Show hidden (private + unlisted) VODs/clips to the channel owner AND admins;
        // everyone else sees public only.
        const isOwner = req.user && req.user.id === channel.user_id;
        const canSeeHidden = !!(isOwner || can(req.user, 'staff.content.view_private'));
        const vodLimit = Math.min(Math.max(parseInt(req.query.vodLimit || '12', 10), 1), 48);
        const vodOffset = Math.max(parseInt(req.query.vodOffset || '0', 10), 0);
        const ALLOWED_VOD_ORDERS = new Set(['newest', 'oldest', 'views', 'peak_viewers']);
        const vodOrderBy = ALLOWED_VOD_ORDERS.has(req.query.vodOrderBy) ? req.query.vodOrderBy : 'newest';
        // Accept managed stream by numeric ID or slug
        let vodManagedStreamId = null;
        if (req.query.vodManagedStreamId) {
            const rawMsId = req.query.vodManagedStreamId;
            const numId = parseInt(rawMsId, 10);
            if (!isNaN(numId) && String(numId) === String(rawMsId)) {
                vodManagedStreamId = numId;
            } else {
                // Try slug resolution
                const msRow = await db.getManagedStreamBySlug(channel.user_id, rawMsId);
                if (msRow) vodManagedStreamId = msRow.id;
            }
        } else if (req.query.vodManagedStreamSlug) {
            const msRow = await db.getManagedStreamBySlug(channel.user_id, req.query.vodManagedStreamSlug);
            if (msRow) vodManagedStreamId = msRow.id;
        }
        const clipLimit = Math.min(Math.max(parseInt(req.query.clipLimit || '12', 10), 1), 48);
        const clipOffset = Math.max(parseInt(req.query.clipOffset || '0', 10), 0);
        const clipsOfLimit = Math.min(Math.max(parseInt(req.query.clipsOfLimit || '12', 10), 1), 48);
        const clipsOfOffset = Math.max(parseInt(req.query.clipsOfOffset || '0', 10), 0);
        const aiClipsLimit = Math.min(Math.max(parseInt(req.query.aiClipsLimit || '12', 10), 1), 48);
        const aiClipsOffset = Math.max(parseInt(req.query.aiClipsOffset || '0', 10), 0);
        // The 15s live/offline status poll passes ?pollOnly=1 — it only reads live streams
        // + viewer counts, so skip the 6 heavy VOD/clip listing+count queries entirely.
        const pollOnly = req.query.pollOnly === '1' || req.query.pollOnly === 'true';
        // VOD/clip rows live in OpenVibe.Media now — list through the media client.
        // TODO(contract): list filters (user_id/include_private/managed_stream_id/
        // channel_user_id/order) follow the inherited query shapes.
        const media = require('../media-client');
        const mediaLookups = require('../media-proxy/lookups');
        const _rows = (r, k) => (r && r[k]) || (Array.isArray(r) ? r : []);
        let vods = [], vodTotal = 0, clips = [], clipTotal = 0, clipsOfStreams = [], clipsOfTotal = 0, clipsOfFailed = false, aiClips = [], aiClipsTotal = 0;
        if (!pollOnly) {
            // People's clips and the AI's are separate lists (roadmap 33.6: made, then derived). The
            // auto-clip job cuts in the streamer's name, so without auto_generated=0 its clips would
            // be listed as clips the streamer made. Rows are checked again in case Media ignores it.
            const isAi = (c) => !!(c && (c.auto_generated === true || Number(c.auto_generated) === 1));
            const ownerReal = isOwner ? { real: 1 } : {};
            const [vr, cr, cor, air] = await Promise.all([
                media.listVods({ user_id: channel.user_id, include_private: canSeeHidden ? 1 : 0, managed_stream_id: vodManagedStreamId || undefined, order: vodOrderBy, limit: vodLimit, offset: vodOffset, ...ownerReal }).catch(() => null),
                media.listClips({ user_id: channel.user_id, include_private: canSeeHidden ? 1 : 0, auto_generated: 0, limit: clipLimit, offset: clipOffset, ...ownerReal }).catch(() => null),
                media.listClips({ channel_user_id: channel.user_id, auto_generated: 0, limit: clipsOfLimit, offset: clipsOfOffset, ...ownerReal }).catch(() => null),
                media.listClips({ channel_user_id: channel.user_id, auto_generated: 1, limit: aiClipsLimit, offset: aiClipsOffset, ...ownerReal }).catch(() => null),
            ]);
            vods = _rows(vr, 'vods'); vodTotal = vr?.total ?? vods.length;
            // A multi-part recording is listed once, by its first part, with a recording summary
            // (parts count, whole duration). About groups parts under one item, so attach the
            // authorized recording metadata — every part row — for the multi-part recordings in
            // this page, and read each first part at whole length (review FIX Live#1625):
            // duration, links and playback come from the recording from the start, never from
            // title guessing. Bounded to the page; a failed lookup leaves the summary only.
            vods.forEach((v) => media.wholeVideo(v));
            const multiPart = vods.filter((v) => v && v.recording && Number(v.recording.parts) > 1 && v.stream_id != null).slice(0, 12);
            await Promise.all(multiPart.map(async (v) => {
                const rec = v.recording || {};
                const recId = Number(rec.recording_id != null ? rec.recording_id : rec.id);
                const advertised = Number(rec.parts) || 0;
                try {
                    const r = await media.listVods({ stream_id: v.stream_id, user_id: channel.user_id, include_private: canSeeHidden ? 1 : 0, order: 'oldest', include_parts: 1, limit: 200, ...ownerReal }, { timeoutMs: 4000 });
                    const rows = _rows(r, 'vods').filter((pp) => {
                        if (!pp || Number(pp.stream_id) !== Number(v.stream_id)) return false;
                        if (!Number.isFinite(recId)) return true;
                        const pr = pp.recording || {};
                        const rid = Number(pr.recording_id != null ? pr.recording_id : pr.id);
                        return Number.isFinite(rid) && rid === recId;
                    });
                    if (rows.length > 1) v.recording_parts = rows.map((pp) => ({ ...pp }));
                    if (advertised > rows.length) { v.recording_parts_partial = true; v.recording = { ...rec, partial: true }; }
                } catch { v.recording_parts_partial = true; v.recording = { ...rec, partial: true }; }
            }));
            clips = _rows(cr, 'clips').filter((c) => !isAi(c)); clipTotal = cr?.total ?? clips.length;
            clipsOfStreams = _rows(cor, 'clips').filter((c) => !isAi(c)); clipsOfTotal = cor?.total ?? clipsOfStreams.length; clipsOfFailed = cor == null;
            aiClips = _rows(air, 'clips').filter(isAi); aiClipsTotal = air?.total ?? aiClips.length;
            // Media's include_private=0 reads the old visibility column; a row shared with named people or by link can
            // still say public there. Everyone but the owner and staff gets what everyone may see: finished public
            // recordings and public clips (lookups.isPublic reads the current audience). Clips others took of this
            // channel are not the owner's to see either, unless they took them or are staff.
            if (!canSeeHidden) {
                vods = vods.filter((v) => mediaLookups.isPublic(v) && mediaLookups.finished(v));
                clips = clips.filter(mediaLookups.isPublic);
                aiClips = aiClips.filter(mediaLookups.isPublic);
            }
            const staffView = can(req.user, 'staff.content.view_private');
            // A row Media sent empty is no clip: it is dropped here, not read (reading it answered a signed-in viewer 500).
            clipsOfStreams = clipsOfStreams.filter((c) => !!c && (staffView || mediaLookups.isPublic(c) || (!!req.user && Number(c.user_id) === Number(req.user.id))));
            // For everyone but the owner and staff, an auto-clip follows its source recording as it is now (private,
            // shared or deleted: not listed), as /moments and the server-drawn channel page decide it.
            if (!canSeeHidden) aiClips = await require('../media-proxy/recording-shown').aiClipsShown(aiClips, { waitMs: 1500, checkStream: true });
            // Media only stores our numeric user ids — resolve clip creator names
            // locally so cards don't render "by Unknown". One query for every clipper (it was one per clip, in turn).
            const inList = (ids) => ids.map(() => '?').join(',');
            const clipperIds = [...new Set([...clips, ...clipsOfStreams].map((c) => c && c.user_id).filter((v) => v != null).map(Number).filter(Number.isFinite))];
            if (clipperIds.length) {
                try {
                    const byId = new Map((await db.all(`SELECT id, username, display_name FROM users WHERE id IN (${inList(clipperIds)})`, clipperIds) || []).map((u) => [Number(u.id), u]));
                    for (const c of [...clips, ...clipsOfStreams]) {
                        const u = c && byId.get(Number(c.user_id));
                        if (u) { c.clip_creator_username = u.username; c.clip_creator_display_name = u.display_name; }
                    }
                } catch { /* names are best-effort */ }
            }
            // An AI clip has no clipper: it is "from <streamer>'s stream".
            for (const c of aiClips) { c.ai_label = 'AI clip'; c.source_streamer_username = channel.username; c.source_streamer_display_name = channel.display_name || channel.username; }
            // AI overviews are Live-owned (vod_ai_state / clip_ai_state). Attach the
            // full text too — the card expander swaps the short teaser for it.
            // One query per list (it was one per row, in turn: about 80 round trips for a full channel page).
            const aiShort = async (rows, table, col) => {
                const need = rows.filter((r) => r && r.id != null && !(r.ai_overview_short && r.ai_overview));
                const ids = [...new Set(need.map((r) => Number(r.id)).filter(Number.isFinite))];
                if (!ids.length) return;
                try {
                    const byId = new Map((await db.all(`SELECT ${col} AS id, ai_overview_short, ai_overview FROM ${table} WHERE ${col} IN (${inList(ids)})`, ids) || []).map((x) => [Number(x.id), x]));
                    for (const r of need) {
                        const x = byId.get(Number(r.id));
                        if (x && x.ai_overview_short && !r.ai_overview_short) r.ai_overview_short = x.ai_overview_short;
                        if (x && x.ai_overview && !r.ai_overview) r.ai_overview = x.ai_overview;
                    }
                } catch { /* best-effort */ }
            };
            await Promise.all([
                aiShort(vods, 'vod_ai_state', 'vod_id'), aiShort(clips, 'clip_ai_state', 'clip_id'),
                aiShort(clipsOfStreams, 'clip_ai_state', 'clip_id'), aiShort(aiClips, 'clip_ai_state', 'clip_id'),
            ]);
            // Views (Task 14): public counts on cards for everyone; the owner's own channel also gets the real
            // numbers under views_real. counts.real itself never leaves the server.
            for (const list of [vods, clips, clipsOfStreams, aiClips]) for (const row of list) takeViews(row, { owner: !!isOwner });
        }
        // Follows are Network's (ADR-030): its count, and the viewer's follow as Network last answered it.
        const networkFollows = require('../social/network-follows');
        const followerCount = await networkFollows.followerCount(channel.user_id);
        const isFollowing = req.user ? await networkFollows.isFollowing(req.user.id, channel.user_id) : false;
        // Managed streams for this channel
        const allSlots = await db.getManagedStreamsByUserId(channel.user_id) || [];
        const managedStreams = allSlots.filter((ms) => !ms.unlisted || ownAsk || db.unlistedSlotOpens(ms, slotRef, { byNumber: ownRead }));
        const hiddenSlots = new Set(allSlots.filter((ms) => !managedStreams.includes(ms)).map((ms) => Number(ms.id)));
        // Its last session and recent starts: never a private or unlisted agent stream's (it has its own page), nor a
        // session kept unlisted after its hidden slot was deleted, but for the streamer's own ask.
        const history = pollOnly ? [] : (await db.getStreamsByUserId(channel.user_id, 16).catch(() => []))
            .filter((s) => !hiddenSlots.has(Number(s.managed_stream_id)) && (ownAsk || (!s.agent_hidden && !s.kept_unlisted)));
        const lastSession = history.find((s) => !s.is_live && s.ended_at);
        const lastVod = lastSession && vods.find((v) => Number(v.stream_id) === Number(lastSession.id));

        // Per-slot external viewer counts for each live stream. Everything is keyed by the stream's own
        // managed_stream_id (slot) so a channel running two slots doesn't mix one slot's platform counts onto the other.
        const restreamManager = require('./restream-manager');
        for (const ls of liveStreams) {
            const { ext, externalComplete, sockets, ai, aiCounted } = await liveCounts(ls);
            // Per-slot external (Twitch/Kick/YouTube, legacy restream and OpenRestream destinations alike -
            // merged inside viewer-totals liveCounts) attached to this stream.
            ls.platform_viewers = ext.breakdown;
            ls.external_viewer_count = ext.total;
            ls.viewer_count_complete = externalComplete;
            ls.ai_viewer_count = Math.max(0, Number(ai) || 0);
            ls.ai_counted = aiCounted !== false;
            // Where it is watched, OpenVibe first (viewer-places.js): the player's count and the broadcaster's add these
            // up and list them on a tap. OpenVibe's own is the larger of Chat's count and the player sockets'; AI
            // viewers are their own place beside it (Task CO), counted only if the streamer's channel setting says so.
            ls.viewer_places = viewerPlaces({ native: Math.max(ls.viewer_count || 0, sockets), platforms: ext.breakdown, ai: ls.ai_viewer_count, countAi: ls.ai_counted });
            ls.total_viewer_count = ls.viewer_places.total;
            ls.viewer_counts = { native: Math.max(ls.viewer_count || 0, sockets), external: ls.external_viewer_count, ai: ls.ai_viewer_count, total: ls.total_viewer_count };
        }

        // Include restream destination links (Twitch/Kick/YouTube) for live streams.
        // SLOT-ONLY: only show destinations bound to the managed_stream_id of the active live
        // stream(s). Never silently fall back to all account-level destinations — that caused
        // stale old-slot badges to appear on new streams.
        // Migration aid: if a live stream has NO managed_stream_id (legacy session), include
        // destinations that are also unbound (null managed_stream_id) as a temporary fallback
        // while the DB backfill migration has not yet run.
        let restreamLinks = null;
        let externalViewers = null;
        if (liveStreams.length > 0) {
            // The person's destinations: Live's rows, or theirs on OpenRestream (kept 15 s there: server/openre/destinations.js).
            const view = await require('../openre/destinations').channelView(channel.user_id, liveStreams);
            const allDests = view.rows;

            // Collect managed_stream_ids for all current live sessions
            const activeManagedIds = new Set(
                liveStreams.map(s => s.managed_stream_id).filter(Boolean)
            );

            let dests;
            if (activeManagedIds.size > 0) {
                // Slot-bound: only show destinations that belong to one of the live slots
                dests = allDests.filter(d => d.managed_stream_id && activeManagedIds.has(d.managed_stream_id));
            } else {
                // Legacy live session with no managed_stream_id — show unbound destinations only
                dests = allDests.filter(d => !d.managed_stream_id);
                if (dests.length > 0) {
                    console.warn(`[Restream] Channel ${channel.user_id} has a live stream with no managed_stream_id — showing unbound destinations. Run DB backfill migration.`);
                }
            }

            const enabledWithUrl = dests.filter(d => d.enabled && d.channel_url);
            if (enabledWithUrl.length > 0) {
                // Each live stream's restreams: Live's sessions, or the stream's outputs on OpenRestream
                const streamStatuses = view.statuses || liveStreams.flatMap(ls => restreamManager.getStreamStatus(ls.id));
                restreamLinks = enabledWithUrl.map(d => {
                    // Check if this destination is actively streaming
                    const activeSession = streamStatuses.find(s => s.destId === d.id && (s.status === 'live' || s.status === 'starting'));
                    const relayInfo = chatRelayService.getRelayInfo(liveStreams[0].id);
                    const hasRelay = relayInfo?.some(r => r.destId === d.id);

                    // Determine if actually live on the platform:
                    // - If we have a platform-level signal (Twitch Helix, Kick Pusher), use it
                    // - Otherwise fall back to session status with a 60s grace period for new sessions
                    let isLive = false;
                    if (activeSession) {
                        const platformLive = restreamManager.isPlatformLive(d.id);
                        if (platformLive != null) {
                            isLive = platformLive;
                        } else if (view.by === 'openre' && activeSession.status === 'live') {
                            // OpenRestream's output is live once the platform took the push; Live polls no platform for it.
                            isLive = true;
                        } else {
                            const sessionAge = Date.now() - (activeSession.startedAt || Date.now());
                            isLive = sessionAge < 60000;
                        }
                    }

                    return {
                        platform: d.platform,
                        name: d.name,
                        channel_url: d.channel_url,
                        is_live: isLive,
                        chat_relayed: !!hasRelay,
                        viewer_count: restreamManager.getCachedViewerCount(d.id),
                        managed_stream_id: d.managed_stream_id || null,
                    };
                });
            }

            // Channel-wide external summary = sum of each live slot's per-slot totals
            // (used only for the cumulative "across N streams" line; per-slot values live
            // on each stream object for the watched-slot badge).
            let channelExternalTotal = 0;
            const channelBreakdown = [];
            for (const ls of liveStreams) {
                channelExternalTotal += ls.external_viewer_count || 0;
                if (Array.isArray(ls.platform_viewers)) channelBreakdown.push(...ls.platform_viewers);
            }
            if (channelExternalTotal > 0 || channelBreakdown.length > 0) {
                externalViewers = {
                    total: channelExternalTotal,
                    platform_viewers: channelBreakdown,
                };
            }
        }

        // Strip private fields from public channel response
        const publicChannel = { ...channel, follower_count: followerCount, is_following: isFollowing };
        // Re-sanitize on every read: covers rows saved before offline-html-sanitize.js existed,
        // with no backfill migration needed, at the cost of re-running a cheap parse per request.
        if (publicChannel.offline_html) publicChannel.offline_html = sanitizeOfflineHtml(publicChannel.offline_html);
        if (publicChannel.offline_css) publicChannel.offline_css = sanitizeOfflineCss(publicChannel.offline_css);
        // Whether the weather widget is on (without leaking the zip) — used by the
        // client to decide if the About tab should show.
        publicChannel.weather_enabled = !!(channel.weather_zip && channel.weather_detail && channel.weather_detail !== 'off');
        // The channel's category pill: the streamer's pick first, the AI's read when nothing was picked.
        { const shown = require('./category').shownCategory(channel); publicChannel.shown_category = shown.category; publicChannel.category_inferred = shown.inferred; }
        // About-tab edit permission: the owner always can; channel mods can only when
        // the streamer has opted in (mods_can_edit_about). Surfaced so the client can
        // show the pencil edit button to the right people.
        let modsCanEditAbout = false;
        let _modSettings = {};
        let viewerIsChannelMod = false;
        try {
            const m = await moderation.getChannelModeration(channel.id);
            _modSettings = m.settings || {};
            modsCanEditAbout = !!_modSettings.mods_can_edit_about;
            viewerIsChannelMod = !!(req.user && m.moderator_ids.includes(Number(req.user.id)));
        } catch { /* default off */ }
        // Public chat limits so the client can cap the input + truncate TTS to the streamer's max.
        publicChannel.chat_limits = publicChatLimits(_modSettings);
        publicChannel.mods_can_edit_about = modsCanEditAbout;
        publicChannel.viewer_can_edit_about = !!(isOwner || (modsCanEditAbout && viewerIsChannelMod));
        // Social links (server/social/links.js): saved links plus connected restream platforms. Editors also get
        // what the editor needs (connected platforms, restreams with no public link yet, hidden ones).
        try {
            const socials = await require('../social/links').channelSocialLinks(channel, db, { owner: publicChannel.viewer_can_edit_about });
            publicChannel.social_links = socials.links;
            if (publicChannel.viewer_can_edit_about) publicChannel.social_links_editor = { connected: socials.connected, restreams_without_link: socials.restreams_without_link, hidden_auto: socials.hidden_auto };
        } catch { publicChannel.social_links = []; }
        // Streamer AI overview for the top of the About tab (unless the streamer hid it).
        // `hide_ai_overview` rides along on the channel row spread above.
        try {
            const _ov = pollOnly ? null : await require('../media-proxy/hidden-streams').overviewFor(channel.user_id);
            // A row stored as the AI's JSON before the write path unwrapped it reads as its prose (12-12).
            const _ovText = (_ov && (_ov.overview || _ov.overview_short)) || null;
            publicChannel.ai_overview = _ovText ? (db.aiTextFromJson(_ovText).text || null) : null;
        } catch { publicChannel.ai_overview = null; }
        delete publicChannel.weather_zip;
        delete publicChannel.stream_key;
        delete publicChannel.vod_recording_enabled;
        delete publicChannel.force_vod_recording_disabled;
        // The binding is only shown through `bot_embed` below, and only with LIVE_BOT_EMBED on.
        delete publicChannel.bot_robot_id;
        delete publicChannel.bot_controls_mode;
        const botEmbed = require('../bot/embed').channelEmbed(channel);
        // Each live stream shows its slot's robot, or none, or the channel's (12-12, per-stream robots): the page uses the
        // stream it plays. The slot's own row stays the owner's.
        for (const s of liveStreams) {
            if (botEmbed !== undefined) s.bot_embed = require('../bot/embed').streamEmbed(channel, s);
            delete s.managed_stream_bot_attach;
        }

        // Counts for tab badges. Owner/mods see hidden ones too. Pastes are counted by
        // OpenVibe.Community and taken clips by OpenVibe.Media (media-proxy/lookups.js).
        let pasteTotal = 0, clipsTakenTotal = 0, aiEventTotal = 0;
        if (!pollOnly) {
            const lookups = require('../media-proxy/lookups');
            const owner = await db.getUserById(channel.user_id);
            [pasteTotal, clipsTakenTotal] = await Promise.all([
                lookups.countUserPastes(owner, { hidden: canSeeHidden ? (isOwner ? 'owner' : 'staff') : false }),
                lookups.countClipsTaken(channel.user_id, { includePrivate: canSeeHidden }),
            ]);
        }
        try { const shown = pollOnly ? null : await require('../media-proxy/hidden-streams').forUser(channel.user_id);
            aiEventTotal = shown && shown.complete ? await db.countStreamMemoriesByUser(channel.user_id, { without: shown.hidden }) : 0; } catch { /* */ }

        // Tab-hide flags: when a streamer defaults ALL their slots' VODs (or clips) to private,
        // and there's no public content to show, hide that tab on the public channel page.
        // (Gating on an empty count means we never hide a tab that still has public content.)
        // A slot with no visibility of its own follows the account's.
        const _slotVis = managedStreams.map(ms => ms.default_vod_visibility || channel.default_vod_visibility || 'public');
        const _slotClipVis = managedStreams.map(ms => ms.default_clip_visibility || channel.default_clip_visibility || 'public');
        const allVodPrivate = _slotVis.length
            ? _slotVis.every(v => v === 'private')
            : ((channel.default_vod_visibility || 'public') === 'private');
        const allClipPrivate = _slotClipVis.length
            ? _slotClipVis.every(v => v === 'private')
            : ((channel.default_clip_visibility || 'public') === 'private');
        const videos_tab_hidden = !pollOnly && allVodPrivate && vodTotal === 0;
        const clips_tab_hidden = !pollOnly && allClipPrivate && clipTotal === 0 && clipsOfTotal === 0 && aiClipsTotal === 0;
        // Always on (LIVE_RERUNS): OpenRestream plays recordings again while the streamer is not live. Never a stream.
        const rerun = liveStreams.length ? null : await require('../openre/reruns').forChannel(channel.user_id);

        const response = {
            videos_tab_hidden,
            clips_tab_hidden,
            pasteTotal,
            clipsTakenTotal,
            aiEventTotal,
            channel: publicChannel,
            last_session: lastSession ? {
                title: lastSession.title || null,
                ended_at: lastSession.ended_at,
                duration_seconds: lastSession.duration_seconds || 0,
                vod_id: lastVod ? lastVod.id : null,
            } : null,
            recent_starts: history.filter((s) => s.started_at && !s.is_live).map((s) => s.started_at),
            // The language this channel lives in (explicit setting or detected from the bio) —
            // drives the chat auto-translation notice, the live-captions panel and bio translation.
            language: await i18n.channelMeta(channel.user_id),
            stream: liveStreams[0] || null,
            streams: liveStreams,
            ...(rerun ? { rerun } : {}),
            // Slots are rows from `SELECT ms.*` — the owner's ingest key and home ZIP are on them.
            // This endpoint is public, so everyone gets the public projection; the owner reads keys
            // from /api/streams/managed/:id/profile.
            managed_streams: managedStreams.map(publicManagedStream),
            restream_links: restreamLinks,
            external_viewers: externalViewers,
            vods,
            vodTotal,
            vodLimit,
            vodOffset,
            vodOrderBy,
            vodManagedStreamId: vodManagedStreamId || null,
            vodHasMore: vodOffset + vods.length < vodTotal,
            clips,
            clipTotal,
            clipLimit,
            clipOffset,
            clipHasMore: clipOffset + clips.length < clipTotal,
            clipsOfStreams,
            clipsOfTotal,
            clipsOfLimit,
            clipsOfOffset,
            clipsOfHasMore: clipsOfOffset + clipsOfStreams.length < clipsOfTotal,
            ...(clipsOfFailed ? { clipsOfFailed: true } : {}),   // Media did not answer: an empty list here is not "none"
            // AI Moments of this channel: auto-clips, listed after people's clips and labelled.
            aiClips,
            aiClipsTotal,
            aiClipsLimit,
            aiClipsOffset,
            aiClipsHasMore: aiClipsOffset + aiClips.length < aiClipsTotal,
            ...(botEmbed !== undefined ? { bot_embed: botEmbed } : {}),
            ...require('../raid/routes').raidsOf(liveStreams),   // a raid counting here: the page loads its bar (LIVE_RAID)
            // The player's buttons are the shared player's for this viewer (LIVE_SHARED_PLAYER, off by default)
            ...(await require('./shared-player').sharedPlayerFor(req.user) ? { shared_player: true } : {}),
        };
        await require('../auth/ai-training-lists').signalMedia(res, [['vod', vods], ['clip', clips], ['clip', clipsOfStreams], ['clip', aiClips]], [{ id: channel.user_id }]);
        res.json(response);
    } catch (err) {
        console.error('[Channels] Get error:', err.message);
        res.status(500).json({ error: 'Failed to get channel' });
    }
}

// ── Most-popular recent VOD + clip (offline-screen "explore" cards) ──
// One answer per channel for a minute, its three Media reads in parallel: they ran one after another on every view
// of an offline channel (p95 0.77 s, 2026-10-17). The answer is the same for every visitor (no auth on this route).
const POPULAR_TTL_MS = 60 * 1000;
const POPULAR_PARTIAL_MS = 10 * 1000;
const POPULAR_AI_WAIT_MS = 1500;   // the most an AI clip's recording lookup holds the answer (then: not listed)
const _popularCache = new Map();   // user id → { at, ttl, data }
router.get('/channel/:username/popular', async (req, res) => {
    try {
        const user = await db.getUserByUsername(req.params.username);
        if (!user) return res.status(404).json({ error: 'Not found' });
        const hit = _popularCache.get(user.id);
        if (hit && Date.now() - hit.at < hit.ttl) return res.json(hit.data);
        const media = require('../media-client');
        const lookups = require('../media-proxy/lookups');
        const track = { partial: false };
        // The same rows topContentRanges keeps: finished public recordings and public clips, as their audience is now
        // (a row shared with named people or by link can still say public in its old visibility column). An AI clip also
        // follows the recording it was cut from, as the channel page's AI list does (not known: not listed).
        const [vodRows, clips, ranges] = await Promise.all([
            media.listVods({ user_id: user.id, order: 'views', limit: 12 }).then((r) => r?.vods || (Array.isArray(r) ? r : [])).catch(() => []),
            media.listClips({ channel_user_id: user.id, order: 'views', limit: 12 }).then((r) => r?.clips || (Array.isArray(r) ? r : [])).catch(() => [])
                .then((rows) => require('../media-proxy/recording-shown').clipsShown(rows.filter(lookups.isPublic), { waitMs: POPULAR_AI_WAIT_MS, track, checkStream: true })).catch(() => []),
            Promise.resolve().then(() => lookups.topContentRanges(user, { track })).catch(() => null),
        ]);
        const vods = vodRows.filter((v) => lookups.isPublic(v) && lookups.finished(v));
        for (const v of vods) takeViews(v);
        for (const c of clips) takeViews(c);
        const data = {
            // Singular kept for back-compat; arrays let the offline screen fill the space.
            vod: vods[0] || null,
            clip: clips[0] || null,
            vods,
            clips,
            // Top VOD + clip per time window (week/month/all) for the compact offline cycler.
            ranges,
        };
        if (_popularCache.size >= 500) _popularCache.clear();
        // When Media did not say whether an AI clip's recording is public, the answer left it out; keep that one 10 s.
        _popularCache.set(user.id, { at: Date.now(), ttl: track.partial ? POPULAR_PARTIAL_MS : POPULAR_TTL_MS, data });
        res.json(data);
    } catch (err) {
        res.status(500).json({ error: 'Failed to get popular content' });
    }
});

// ── "Clips Taken" tab: clips this streamer created, filterable by source streamer,
// sortable, self-clips hidden by default. optionalAuth so owners can see their private.
router.get('/channel/:username/clips-taken', optionalAuth, async (req, res) => {
    try {
        const user = await db.getUserByUsername(req.params.username);
        if (!user) return res.status(404).json({ error: 'Not found' });
        const isOwner = req.user && req.user.id === user.id;
        const canSeeHidden = !!(isOwner || can(req.user, 'staff.content.view_private'));
        const ALLOWED_SORT = new Set(['newest', 'oldest', 'views']);
        const orderBy = ALLOWED_SORT.has(req.query.sort) ? req.query.sort : 'newest';
        const sourceStreamerId = parseInt(req.query.of, 10) || null;
        // Default hides self-clips unless a specific streamer is chosen or includeSelf=1.
        const includeSelf = req.query.includeSelf === '1' || req.query.includeSelf === 'true';
        const hideSelf = !sourceStreamerId && !includeSelf;
        const limit = Math.min(Math.max(parseInt(req.query.limit || '12', 10), 1), 48);
        const offset = Math.max(parseInt(req.query.offset || '0', 10), 0);
        // Clip rows come from OpenVibe.Media now (creator-scoped listing).
        // TODO(contract): source-streamer/self filters follow the inherited query shapes.
        const media = require('../media-client');
        const r = await media.listClips({
            user_id: user.id, include_private: canSeeHidden ? 1 : 0, order: orderBy,
            source_streamer_id: sourceStreamerId || undefined, hide_self: hideSelf ? 1 : 0,
            auto_generated: 0,   // the auto-clip job cuts in the streamer's name; those clips are not ones they took
            limit, offset, ...(isOwner ? { real: 1 } : {}),
        }).catch(() => null);
        // As the channel page's own lists: a clip shared with named people or by link is the owner's and staff's only.
        const isPublicNow = require('../media-proxy/lookups').isPublic;
        const clips = (await Promise.all((r?.clips || (Array.isArray(r) ? r : [])).filter((c) => canSeeHidden || isPublicNow(c)).map(async c => {
            // Overlay Live-owned source-streamer fields (Media only stores our id).
            const streamer = c.channel_user_id != null ? await db.getUserById(c.channel_user_id) : null;
            if (streamer) {
                c.source_streamer_id = c.channel_user_id;
                c.source_streamer_username = streamer.username;
                c.source_streamer_display_name = streamer.display_name;
            }
            return takeViews(c, { owner: !!isOwner });
        })));
        const total = r?.total ?? clips.length;
        const facets = (r?.facets || []).map(f => ({ ...f, is_self: f.streamer_id === user.id }));
        await require('../auth/ai-training-lists').signalMedia(res, [['clip', clips]], [{ id: user.id }]);
        res.json({ clips, total, facets, limit, offset, hasMore: offset + clips.length < total, sort: orderBy, of: sourceStreamerId, includeSelf });
    } catch (err) {
        console.error('[Channels] clips-taken error:', err.message);
        res.status(500).json({ error: 'Failed to get clips' });
    }
});

// ── Lightweight live-only channel endpoint (fast player init) ──
// Returns ONLY the data needed to start the player — no VODs, clips, or heavy queries
// The viewer count overlay (public/obs/viewers.html at /obs/viewers/<username>[/<slot>], 12-16, the owner for a streamer
// on IRL Pro): the channel's viewers by place, summed across its live slots, or one slot's (?slot=<id or slug>). Public:
// the same numbers the channel page shows. → { username, live, total, places: [{ key, name, count }] }
router.get('/channel/:username/viewers', async (req, res) => {
    try {
        res.set('Cache-Control', 'public, max-age=5');
        const channel = await db.getChannelByUsername(req.params.username);
        if (!channel) return res.status(404).json({ error: 'Channel not found' });
        const slot = String(req.query.slot || '').trim().slice(0, 80);
        let liveStreams = await db.getChannelLiveStreams(channel.user_id, { slot });
        if (slot) liveStreams = liveStreams.filter((ls) => String(ls.managed_stream_id) === slot || String(ls.managed_stream_slug || '') === slot);
        const byKey = new Map();
        for (const ls of liveStreams) {
            const c = await liveCounts(ls);
            const { places } = viewerPlaces({ native: Math.max(ls.viewer_count || 0, c.sockets), platforms: c.ext.breakdown, ai: c.ai, countAi: c.aiCounted !== false });
            for (const p of places) {
                const k = p.key === 'custom' ? `custom:${p.name}` : p.key;
                const had = byKey.get(k);
                if (!had) byKey.set(k, { key: p.key, name: p.name, count: p.count, ...(p.counted === false ? { counted: false } : {}) });
                else {
                    had.count = had.count == null && p.count == null ? null : (had.count || 0) + (p.count || 0);
                    if (p.counted === false) had.counted = false;
                }
            }
        }
        const places = [...byKey.values()];
        res.json({
            username: channel.username, display_name: channel.display_name || channel.username, live: liveStreams.length > 0,
            total: places.reduce((n, p) => n + (p.counted === false ? 0 : (p.count || 0)), 0), places,
        });
    } catch (err) {
        console.error('[Channels] Viewers error:', err.message);
        res.status(500).json({ error: 'Failed to get viewer counts' });
    }
});

router.get('/channel/:username/live', optionalAuth, async (req, res) => {
    try {
        const enforce = process.env.LIVE_NETWORK_HANDLES === '1';
        res.set('Cache-Control', enforce ? 'no-store' : 'public, max-age=3');
        // The answer depends on who asks (the streamer's own read below): a shared cache keys it by the sign-in too.
        res.vary('Authorization'); res.vary('Cookie');
        const person = enforce ? await require('../auth/usernames').activeUser(req.params.username) : null;
        if (enforce && !person) return res.status(404).json({ error: 'Channel not found' });
        const channel = person ? await db.getPublicChannelByUserId(person.id) : await db.getChannelByUsername(req.params.username);
        if (!channel) return res.status(404).json({ error: 'Channel not found' });

        // The streamer's own read (a chat pop-out of their stream) opens their unlisted slot by its numbers too, as the
        // channel page's read does (channelPage); that answer is theirs alone, never for a cache.
        const ownRead = !!req.user && Number(req.user.id) === Number(channel.user_id);
        if (ownRead) res.set('Cache-Control', 'private, no-store');
        const liveStreams = await db.getChannelLiveStreams(channel.user_id, { slot: String(req.query.slot || '').slice(0, 80), stream: parseInt(req.query.stream, 10) || null, owner: ownRead });
        // The live card's hover preview: Media's DVR playlist of the recording in progress (media-proxy/live-preview.js).
        require('../media-proxy/live-preview').attach(liveStreams);
        require('./live-thumb-cadence').markListed(liveStreams.map((x) => x.id));
        for (const liveStream of liveStreams) {
            // Use managed stream key from the JOIN, else fall back to user key
            const lsKey = liveStream.managed_stream_key
                || (await db.getUserById(liveStream.user_id))?.stream_key;
            // Preserve the endpoint today's player reads; the new playback descriptor is gated separately.
            const endpoint = await streamOffers.endpointFor(liveStream, { key: lsKey, jsmpegRelay, webrtcEndpoint, jsmpegPublicUrl: config.jsmpeg.publicUrl });
            if (endpoint !== undefined) liveStream.endpoint = endpoint;
            // Whether this live slot is being recorded server-side — if so, the client can
            // cut clips on the SERVER (no CPU-heavy client-side MediaRecorder buffer).
            try { liveStream.server_clip = recorder.canServerClip(liveStream.id); } catch { liveStream.server_clip = false; }
            delete liveStream.stream_key;
            delete liveStream.managed_stream_key;
        }
        await attachPlaybackOffers(liveStreams, { baseUrl: config.baseUrl });
        // captions: true while the stream's words are captioned: an HLS, FLV or JSMPEG player opens its captions socket.
        await require('../ai/encoder-captions').markShown(liveStreams);
        if (liveStreams.some(stream => stream.playback)) res.set('Cache-Control', 'private, no-store');

        let chatLimits;
        if (req.query.chatLimits === '1') {
            const policy = await moderation.getChannelModeration(channel.id);
            chatLimits = publicChatLimits(policy.settings || {});
        }
        // Always on (LIVE_RERUNS): the offline page's poll learns here that a rerun plays now (or no longer does) and starts
        // or drops it in place, with the day of the recording that plays. A real stream always wins: no rerun beside one.
        const rerun = liveStreams.length ? null : await require('../openre/reruns').forChannel(channel.user_id);
        res.json({
            channel: { username: channel.username, display_name: channel.display_name, user_id: channel.user_id,
                subject_id: await require('../auth/identity-sync').subjectOf(channel.user_id),
                is_nsfw: Number(channel.is_nsfw) ? 1 : 0,   // marked mature while a stream runs: the stream's own flag is from its start
                ...(chatLimits ? { chat_limits: chatLimits } : {}) },
            streams: liveStreams,
            ...(rerun ? { rerun } : {}),
        });
    } catch (err) {
        console.error('[Channels] Live-only error:', err.message);
        res.status(500).json({ error: 'Failed to get live stream data' });
    }
});

// ── Get Own Channel ──────────────────────────────────────────
router.get('/channel', requireAuth, async (req, res) => {
    try {
        await db.ensureChannel(req.user.id);
        const channel = await db.getChannelByUserId(req.user.id);
        res.json(channel || {});
    } catch (err) {
        console.error('[Channels] Get own error:', err.message);
        res.status(500).json({ error: 'Failed to get channel' });
    }
});

// ── Update Own Channel ───────────────────────────────────────
router.put('/channel', requireAuth, async (req, res) => {
    try {
        await db.ensureChannel(req.user.id);
        const { is_nsfw, auto_record, vod_recording_enabled } = req.body;
        const title = cleanText(req.body.title, { maxLength: MAX_TITLE_LENGTH });
        const description = cleanText(req.body.description, { maxLength: MAX_DESCRIPTION_LENGTH, allowEmpty: true });
        const category = cleanText(req.body.category, { maxLength: MAX_CATEGORY_LENGTH });
        const protocol = cleanProtocol(req.body.protocol);
        const panels = cleanPanels(req.body.panels);
        const defaultVodVisibility = cleanVisibility(req.body.default_vod_visibility);
        const defaultClipVisibility = cleanVisibility(req.body.default_clip_visibility);

        // Weather settings
        let weatherZip;
        if (hasOwn(req.body, 'weather_zip')) {
            const raw = (req.body.weather_zip || '').toString().trim();
            weatherZip = raw === '' ? null : raw.replace(/[^0-9a-zA-Z\s-]/g, '').slice(0, 10);
        }
        const ALLOWED_WEATHER_DETAIL = new Set(['off', 'basic', 'hourly', 'detailed']);
        let weatherDetail;
        if (hasOwn(req.body, 'weather_detail')) {
            const wd = (req.body.weather_detail || '').toString().trim();
            weatherDetail = ALLOWED_WEATHER_DETAIL.has(wd) ? wd : undefined;
        }

        if ((hasOwn(req.body, 'title') && title === null)
            || (hasOwn(req.body, 'description') && description === null)
            || (hasOwn(req.body, 'category') && category === null)
            || (hasOwn(req.body, 'protocol') && protocol === null)
            || (hasOwn(req.body, 'panels') && panels === null)
            || (hasOwn(req.body, 'default_vod_visibility') && defaultVodVisibility === null)
            || (hasOwn(req.body, 'default_clip_visibility') && defaultClipVisibility === null)) {
            return res.status(400).json({ error: 'Invalid channel settings' });
        }

        const fields = {};
        if (title !== undefined) fields.title = title;
        if (description !== undefined) fields.description = description;
        if (category !== undefined) fields.category = category;
        if (protocol !== undefined) fields.protocol = protocol;
        if (is_nsfw !== undefined) fields.is_nsfw = cleanBooleanFlag(is_nsfw) ? 1 : 0;
        if (auto_record !== undefined) fields.auto_record = cleanBooleanFlag(auto_record) ? 1 : 0;
        if (vod_recording_enabled !== undefined) {
            fields.vod_recording_enabled = cleanBooleanFlag(vod_recording_enabled) ? 1 : 0;
        }
        if (panels !== undefined) fields.panels = panels;
        if (defaultVodVisibility !== undefined) {
            fields.default_vod_visibility = defaultVodVisibility;
        }
        if (defaultClipVisibility !== undefined) {
            fields.default_clip_visibility = defaultClipVisibility;
        }
        if (weatherZip !== undefined) fields.weather_zip = weatherZip;
        if (weatherDetail !== undefined) fields.weather_detail = weatherDetail;
        if (hasOwn(req.body, 'weather_show_location')) {
            fields.weather_show_location = cleanBooleanFlag(req.body.weather_show_location) ? 1 : 0;
        }
        if (hasOwn(req.body, 'hide_ai_overview')) {
            fields.hide_ai_overview = cleanBooleanFlag(req.body.hide_ai_overview) ? 1 : 0;
        }
        if (hasOwn(req.body, 'ai_overview_pref')) {
            const p = String(req.body.ai_overview_pref || 'auto').trim();
            if (['auto', 'show', 'hide'].includes(p)) fields.ai_overview_pref = p;
        }
        // Whether OpenVibe's AI may make Moments from this channel's streams (roadmap 33.7).
        if (hasOwn(req.body, 'ai_derivation_enabled')) {
            fields.ai_derivation_enabled = cleanBooleanFlag(req.body.ai_derivation_enabled) ? 1 : 0;
        }
        // Who may raid this channel (server/raid/routes.js): everyone, people it follows, or nobody.
        if (hasOwn(req.body, 'raids_from')) {
            const r = String(req.body.raids_from || '');
            if (!['everyone', 'follows', 'nobody'].includes(r)) return res.status(400).json({ error: 'Invalid channel settings' });
            fields.raids_from = r;
        }
        // Chat/stream language: 'auto' (detect from bio) or an ISO code from i18n.LANG_NAMES.
        if (hasOwn(req.body, 'chat_language')) {
            const l = String(req.body.chat_language || 'auto').trim().toLowerCase();
            if (i18n.isAllowedLang(l)) { fields.chat_language = l; i18n.invalidateChannel(req.user.id); }
        }

        // Offline screen config (asset is uploaded separately at /channel/offline-screen)
        if (hasOwn(req.body, 'offline_screen_type')) {
            const t = String(req.body.offline_screen_type || 'none').trim();
            if (['none', 'image', 'video', 'html'].includes(t)) fields.offline_screen_type = t;
        }
        // Sanitized on write (basic markup, no script/frames/forms — see offline-html-sanitize.js)
        // and again on every read below, so rows saved before this sanitizer existed are covered too.
        if (hasOwn(req.body, 'offline_html')) fields.offline_html = sanitizeOfflineHtml(String(req.body.offline_html || '').slice(0, 20000));
        if (hasOwn(req.body, 'offline_css')) fields.offline_css = sanitizeOfflineCss(String(req.body.offline_css || '').slice(0, 20000));

        if (Object.keys(fields).length > 0) {
            await db.updateChannel(req.user.id, fields);
            // The server-rendered channel page keeps a copy a minute: an AI overview just hidden leaves it now.
            if ('hide_ai_overview' in fields || 'ai_overview_pref' in fields) require('../seo/pages').invalidateChannels();
        }
        // The account's recording visibility for every slot at once (12-05, the owner: "change this globally for your
        // account … rather than just per stream slot"): apply_to_slots clears each slot's own choice, so all follow it.
        let slotsFollowing = null;
        if (cleanBooleanFlag(req.body.apply_to_slots) && (defaultVodVisibility || defaultClipVisibility)) {
            slotsFollowing = await db.followAccountVisibility(req.user.id, { vod: !!defaultVodVisibility, clip: !!defaultClipVisibility });
        }

        const channel = await db.getChannelByUserId(req.user.id);
        res.json(slotsFollowing == null ? { channel } : { channel, slots_following: slotsFollowing });
    } catch (err) {
        // (falls through to the shared handler below)
        console.error('[Channel] update error:', err.message);
        return res.status(500).json({ error: 'Failed to update channel' });
    }
});

// ── Bio in English (for non-English streamers) ────────────────
// Cached by content hash in the translations table; null when the bio is already English
// or AI translation is unavailable.
router.get('/channel/:username/bio-en', async (req, res) => {
    try {
        const user = await db.getUserByUsername(req.params.username);
        if (!user) return res.status(404).json({ error: 'Channel not found' });
        const bio = String(user.bio || '').trim();
        const from = i18n.detectForeignInText(bio);   // any non-English line makes the bio worth translating
        res.set('Cache-Control', 'public, max-age=300');
        if (!bio || !from) return res.json({ from: null, to: 'en', text: null });
        const text = await i18n.translate(bio, { from, to: 'en', context: 'bio' });
        res.json({ from, to: 'en', text: text || null, from_name: i18n.langName(from), flag: i18n.langFlag(from) });
    } catch (err) {
        res.status(500).json({ error: 'Failed to translate bio' });
    }
});

// ── Save a channel's About section (bio + panels) ────────────
// Editable by the channel owner, and by channel moderators when the streamer has
// enabled `mods_can_edit_about`. Targets the channel by username so a mod writes
// to the STREAMER's channel, not their own.
router.put('/channel/:username/about', requireAuth, async (req, res) => {
    try {
        const channel = await db.getChannelByUsername(req.params.username);
        if (!channel) return res.status(404).json({ error: 'Channel not found' });

        const isOwner = req.user.id === channel.user_id;
        let modsCanEditAbout = false;
        let isChannelMod = false;
        try {
            const m = await moderation.getChannelModeration(channel.id);
            modsCanEditAbout = !!m.settings.mods_can_edit_about;
            isChannelMod = m.moderator_ids.includes(Number(req.user.id));
        } catch { /* off */ }
        if (!isOwner && !(modsCanEditAbout && isChannelMod)) {
            return res.status(403).json({ error: 'You do not have permission to edit this About section' });
        }

        // Bio (stored on the streamer's user profile)
        if (hasOwn(req.body, 'bio')) {
            const bio = String(req.body.bio == null ? '' : req.body.bio).replace(/<[^>]*>/g, '').slice(0, 500);
            await db.setUserBio(channel.user_id, bio);
        }
        // Panels (stored on the channel)
        if (hasOwn(req.body, 'panels')) {
            const panels = cleanPanels(req.body.panels);
            if (panels === null) return res.status(400).json({ error: 'Invalid panels' });
            if (panels !== undefined) await db.updateChannel(channel.user_id, { panels });
        }
        // Social links: { links: [{ kind, url | handle, label, preview }], hidden_auto: ['twitch', …] }.
        if (hasOwn(req.body, 'social_links')) {
            const socials = require('../social/links').cleanSocialLinks(req.body.social_links);
            if (socials === null) return res.status(400).json({ error: 'Invalid social links' });
            await db.updateChannel(channel.user_id, { social_links: socials });
        }
        // Show/hide the AI overview at the top of the About tab.
        if (hasOwn(req.body, 'hide_ai_overview')) {
            await db.updateChannel(channel.user_id, { hide_ai_overview: req.body.hide_ai_overview ? 1 : 0 });
        }
        // Tri-state AI-overview preference (auto/show/hide).
        if (hasOwn(req.body, 'ai_overview_pref')) {
            const p = String(req.body.ai_overview_pref || 'auto').trim();
            if (['auto', 'show', 'hide'].includes(p)) await db.updateChannel(channel.user_id, { ai_overview_pref: p });
        }
        if (hasOwn(req.body, 'hide_ai_overview') || hasOwn(req.body, 'ai_overview_pref')) require('../seo/pages').invalidateChannels();

        const updated = await db.getChannelByUsername(req.params.username);
        // getChannelByUsername joins users and selects u.stream_key. This endpoint is reachable by
        // a channel's moderators (that is what edited_by_mod reports), so returning the row as-is
        // handed every mod the streamer's broadcast key — enough to publish to their channel. The
        // rest of this file already redacts it the same way before sending a channel or stream.
        if (updated) { delete updated.stream_key; delete updated.managed_stream_key; }
        res.json({ channel: updated, ...(await aboutSocials(updated)), edited_by_mod: !isOwner });
    } catch (err) {
        console.error('[Channel] about update error:', err.message);
        res.status(500).json({ error: 'Failed to save About section' });
    }
});

// Upload an About-panel image → optimized WebP served from /data/offline.
// Lightweight (no paste feed / cooldowns) — just returns a URL.
router.post('/panel-image', requireAuth, offlineUpload.single('file'), async (req, res) => {
    const tmp = req.file?.path;
    try {
        if (!req.file) return res.status(400).json({ error: 'No file' });
        const mime = (req.file.mimetype || '').toLowerCase();
        if (!/^image\//.test(mime)) { fs.unlink(tmp, () => {}); return res.status(400).json({ error: 'Image required' }); }
        const outName = `panel-${req.user.id}-${Date.now().toString(36)}.webp`;
        if (sharp) {
            await sharp(tmp).rotate().resize({ width: 1280, height: 1280, fit: 'inside', withoutEnlargement: true }).webp({ quality: 82 }).toFile(path.join(OFFLINE_DIR, outName));
        } else {
            fs.copyFileSync(tmp, path.join(OFFLINE_DIR, outName));
        }
        fs.unlink(tmp, () => {});
        res.json({ url: `/data/offline/${outName}` });
    } catch (err) {
        if (tmp) fs.unlink(tmp, () => {});
        res.status(500).json({ error: 'Image upload failed: ' + err.message });
    }
});

// Upload a donation-goal image OR video/gif. Videos/gifs → optimized muted looping
// WebM; images → WebP. Returns { url, type } for the dashboard to attach to a goal.
router.post('/goal-media', requireAuth, offlineUpload.single('file'), async (req, res) => {
    const tmp = req.file?.path;
    try {
        if (!req.file) return res.status(400).json({ error: 'No file' });
        const mime = (req.file.mimetype || '').toLowerCase();
        const isPlainImage = /^image\/(png|jpe?g|webp|avif)$/.test(mime);
        const isVideoish = /^video\//.test(mime) || mime === 'image/gif';
        if (!isPlainImage && !isVideoish) { fs.unlink(tmp, () => {}); return res.status(400).json({ error: 'Unsupported file type' }); }
        const stamp = Date.now().toString(36);
        let outName, type;
        if (isVideoish) {
            outName = `goal-${req.user.id}-${stamp}.webm`;
            await transcodeOfflineWebm(tmp, path.join(OFFLINE_DIR, outName));
            type = 'video';
        } else {
            outName = `goal-${req.user.id}-${stamp}.webp`;
            if (sharp) {
                await sharp(tmp).rotate().resize({ width: 960, height: 960, fit: 'inside', withoutEnlargement: true }).webp({ quality: 82 }).toFile(path.join(OFFLINE_DIR, outName));
            } else {
                fs.copyFileSync(tmp, path.join(OFFLINE_DIR, outName));
            }
            type = 'image';
        }
        fs.unlink(tmp, () => {});
        res.json({ url: `/data/offline/${outName}`, type });
    } catch (err) {
        if (tmp) fs.unlink(tmp, () => {});
        console.error('[GoalMedia] upload error:', err.message);
        res.status(500).json({ error: 'Failed to process goal media: ' + err.message });
    }
});

// Upload an offline-screen asset (image OR video/gif). Videos/gifs are transcoded
// to an optimized muted looping WebM served just for this channel. Images are
// re-encoded to WebP. Sets channels.offline_screen_url + type.
router.post('/channel/offline-screen', requireAuth, offlineUpload.single('file'), async (req, res) => {
    const tmp = req.file?.path;
    try {
        if (!req.file) return res.status(400).json({ error: 'No file' });
        await db.ensureChannel(req.user.id);
        const mime = (req.file.mimetype || '').toLowerCase();
        const isPlainImage = /^image\/(png|jpe?g|webp|avif)$/.test(mime);
        const isVideoish = /^video\//.test(mime) || mime === 'image/gif';
        if (!isPlainImage && !isVideoish) { fs.unlink(tmp, () => {}); return res.status(400).json({ error: 'Unsupported file type' }); }

        const stamp = Date.now().toString(36);
        let outName, type;
        if (isVideoish) {
            outName = `off-${req.user.id}-${stamp}.webm`;
            await transcodeOfflineWebm(tmp, path.join(OFFLINE_DIR, outName));
            type = 'video';
        } else {
            outName = `off-${req.user.id}-${stamp}.webp`;
            if (sharp) {
                await sharp(tmp).rotate().resize({ width: 1920, height: 1920, fit: 'inside', withoutEnlargement: true }).webp({ quality: 82 }).toFile(path.join(OFFLINE_DIR, outName));
                // The sized copies the channel page offers (server/web/offline-sizes.js): a phone takes ~100 KB, not ~300.
                await require('../web/offline-sizes').makeCopies(sharp, path.join(OFFLINE_DIR, outName));
            } else {
                fs.copyFileSync(tmp, path.join(OFFLINE_DIR, outName));
            }
            type = 'image';
        }
        fs.unlink(tmp, () => {});

        // Remove the previous asset (best-effort) to avoid orphans.
        try {
            const prev = (await db.getChannelByUserId(req.user.id))?.offline_screen_url;
            if (prev && prev.startsWith('/data/offline/')) {
                const old = path.join(OFFLINE_DIR, path.basename(prev));
                for (const f of [old, ...require('../web/offline-sizes').copiesOf(old)]) fs.unlink(f, () => {});
            }
        } catch { /* ignore */ }

        const url = `/data/offline/${outName}`;
        await db.updateChannel(req.user.id, { offline_screen_url: url, offline_screen_type: type });
        res.json({ url, type });
    } catch (err) {
        if (tmp) fs.unlink(tmp, () => {});
        console.error('[OfflineScreen] upload error:', err.message);
        res.status(500).json({ error: 'Failed to process offline screen: ' + err.message });
    }
});

// ── Weather for Channel (privacy-preserving): server/streaming/weather.js ──
const { fetchWeather } = require('./weather');

// ── Game summary (roadmap WS-M task 2, PF7) ──────────────────
// The channel owner's public games.progress.summary (level, achievements, playtime) from Network; 204 when none.
router.get('/channel/:username/game', async (req, res) => {
    const channel = await db.getChannelByUsername(req.params.username);
    if (!channel) return res.status(404).json({ error: 'Channel not found' });
    const summary = await require('../auth/game-summary').forUser(channel.user_id);
    res.set('Cache-Control', 'public, max-age=300');
    if (!summary) return res.status(204).end();
    res.json(summary);
});

router.get('/channel/:username/weather', async (req, res) => {
    try {
        const channel = await db.getChannelByUsername(req.params.username);
        if (!channel) return res.status(404).json({ error: 'Channel not found' });

        // Per-slot override: weather is configurable per managed stream slot, so a
        // viewer watching a specific slot gets that slot's weather. Falls back to
        // the channel default. `?managed=<id>` or `?stream=<liveSessionId>`.
        let wZip = channel.weather_zip, wDetail = channel.weather_detail, wShowLoc = channel.weather_show_location;
        try {
            let slot = null;
            const managedId = parseInt(req.query.managed, 10) || null;
            const streamId = parseInt(req.query.stream, 10) || null;
            if (managedId) slot = await db.getManagedStreamById(managedId);
            else if (streamId) { const s = await db.getStreamById(streamId); if (s && s.managed_stream_id) slot = await db.getManagedStreamById(s.managed_stream_id); }
            if (slot && slot.user_id === channel.user_id && slot.weather_zip) {
                wZip = slot.weather_zip;
                wDetail = slot.weather_detail || wDetail;
                wShowLoc = slot.weather_show_location;
            }
        } catch { /* fall back to channel */ }

        if (!wZip || wDetail === 'off') {
            return res.json({ enabled: false });
        }

        const weather = await fetchWeather(wZip);
        if (!weather) return res.json({ enabled: false, error: 'Weather data unavailable' });

        const detail = wDetail || 'basic';

        // Shape response based on detail level — never expose zip code
        const response = { enabled: true, detail };
        // Include UTC offset so frontend can convert streamer-local times to viewer-local
        if (weather.utc_offset_seconds != null) response.utc_offset_seconds = weather.utc_offset_seconds;
        if (wShowLoc) {
            response.location = weather.location;
        }

        // Current conditions (always included if not 'off')
        if (weather.current) {
            response.current = {
                temperature: weather.current.temperature_2m,
                feels_like: weather.current.apparent_temperature,
                humidity: weather.current.relative_humidity_2m,
                weather_code: weather.current.weather_code,
                wind_speed: weather.current.wind_speed_10m,
                wind_direction: weather.current.wind_direction_10m,
                is_day: weather.current.is_day,
            };
        }

        // Hourly forecast — amount depends on detail level
        if (weather.hourly && detail !== 'basic') {
            // Open-Meteo times are naive in the location's timezone.
            // Convert server "now" to the location's local time for comparison.
            const utcOff = weather.utc_offset_seconds || 0;
            const nowUtcMs = Date.now();
            const locationNowMs = nowUtcMs + utcOff * 1000;
            const locationNow = new Date(locationNowMs);
            // Compare as naive strings (YYYY-MM-DDTHH:MM) since hourly times have no TZ
            const locationNowIso = locationNow.toISOString().slice(0, 16);

            const times = weather.hourly.time;
            const startIdx = times.findIndex(t => t >= locationNowIso);
            const hours = detail === 'hourly' ? 8 : 24; // hourly=8h, detailed=24h
            const end = Math.min(startIdx + hours, times.length);

            response.hourly = [];
            for (let i = Math.max(0, startIdx); i < end; i++) {
                const entry = { time: weather.hourly.time[i], temperature: weather.hourly.temperature_2m[i], feels_like: weather.hourly.apparent_temperature[i], weather_code: weather.hourly.weather_code[i], precipitation_probability: weather.hourly.precipitation_probability[i], wind_speed: weather.hourly.wind_speed_10m[i] };
                if (detail === 'detailed') {
                    entry.humidity = weather.hourly.relative_humidity_2m[i];
                    entry.precipitation = weather.hourly.precipitation[i];
                    entry.wind_gusts = weather.hourly.wind_gusts_10m[i];
                    entry.wind_direction = weather.hourly.wind_direction_10m[i];
                    entry.cloud_cover = weather.hourly.cloud_cover[i];
                    entry.visibility = weather.hourly.visibility[i];
                    entry.uv_index = weather.hourly.uv_index[i];
                }
                response.hourly.push(entry);
            }
        }

        // 7-day daily forecast — included for hourly and detailed levels
        if (weather.daily && detail !== 'basic') {
            const d = weather.daily;
            response.daily = [];
            for (let i = 0; i < (d.time || []).length; i++) {
                response.daily.push({
                    date: d.time[i],
                    temp_max: d.temperature_2m_max[i],
                    temp_min: d.temperature_2m_min[i],
                    weather_code: d.weather_code[i],
                    precipitation_sum: d.precipitation_sum[i],
                    precipitation_probability: d.precipitation_probability_max[i],
                    wind_speed_max: d.wind_speed_10m_max[i],
                    sunrise: d.sunrise[i],
                    sunset: d.sunset[i],
                });
            }
        }

        res.json(response);
    } catch (err) {
        console.error('[Weather] Route error:', err.message);
        res.status(500).json({ error: 'Failed to fetch weather' });
    }
});

/**
 * Is a slot 18+ after this save? Mature (is_nsfw) and the 18+ label are one setting: the one the save changed wins; a
 * save that changes neither leaves them as they are (null). Both changed and disagreeing: the label wins.
 */
function adultAfter(stored, nsfwIn, labelsIn) {
    const was = { nsfw: !!Number(stored && stored.is_nsfw), label: contentLabels.labelsOf(stored).labels.includes('18+') };
    const nsfw = nsfwIn === undefined ? null : !!Number(nsfwIn);
    const label = labelsIn ? contentLabels.labelsOf({ content_labels: labelsIn }).labels.includes('18+') : null;
    const nsfwChanged = nsfw !== null && nsfw !== was.nsfw;
    const labelChanged = label !== null && label !== was.label;
    if (labelChanged) return label;
    if (nsfwChanged) return nsfw;
    if (nsfw !== null && label !== null) return nsfw || label;
    if (nsfw !== null) return nsfw;
    if (label !== null) return label;
    return null;
}

// ── List Live Streams ────────────────────────────────────────
router.get('/', optionalAuth, async (req, res) => {
    const wantedTags = parseTagFilter(req.query.tag);
    const wantedCategory = parseCategoryFilter(req.query.category);
    if (wantedTags === null) return res.status(400).json({ error: 'Invalid tag filter' });
    if (wantedCategory === null) return res.status(400).json({ error: 'Invalid category filter' });
    try {
        // Every open home tab polls this every 12 seconds and the response is the same for
        // everyone, so let the browser and the edge answer most of those hits. Kept well under
        // the poll period so a card can never look stale for a whole cycle.
        res.set('Cache-Control', 'public, max-age=5');
        const restreamManager = require('./restream-manager');
        // Every live slot is a stream of its own and is listed, a slot that is also the PIP of its streamer's other
        // stream included (owner, 2026-11-11: "he's live twice … those are 2 different streams"; it was left out
        // since 2026-10-26, so a robot camera shown as a PIP vanished from Live Now while it was the featured stream).
        // The home page is the owner's one clean page (L1): nothing labelled 18+ is listed there, whatever a
        // viewer's prefs say. Every other surface shows it with its chips; this is the only place a label hides.
        // A browser stream is listed once its picture or sound has reached us (media-seen.js, 11-28).
        // 12-12 (the owner's home: "LIVE 1" over "No one is streaming right now", the live slot labelled 18+): how many
        // were left out is said (a count only, never who), so a page can tell the truth instead of looking broken.
        const withMediaNow = require('./media-seen').withMedia(await db.getListedStreams());
        // 18+ streams are listed like every other (12-12, the owner: "It should show 18+ streams on homepage and elsewhere …
        // just blur thumbnail if user hasn't confirmed they are 18"): their cards carry the 18+ label and Shared's ov-gate
        // blurs them until the person confirms once (rule L1's "the home lists nothing 18+" is gone).
        let streams = withMediaNow;
        require('../media-proxy/live-preview').attach(streams);
        require('./live-thumb-cadence').markListed(streams.map((x) => x.id));
        // Filters narrow the list in place, so its order (viewer_count DESC, started_at DESC) is untouched.
        // A stream matches on its own tags or the AI's, without carrying either into the response.
        if (wantedTags.length) {
            streams = streams.filter((s) => {
                const have = streamTagSources(s);
                return wantedTags.some((tag) => have.has(tag));
            });
        }
        if (wantedCategory !== undefined) {
            streams = streams.filter((s) => String(s.category || '').replace(/\s+/g, ' ').trim().toLowerCase() === wantedCategory);
        }
        const channelMap = await db.getChannelsByUserIds(streams.map(s => s.user_id)); // one query, not N
        const enriched = await Promise.all(streams.map(async (s) => {
            const channel = channelMap[s.user_id] || null;
            // Per-slot external viewer counts (Kick/Twitch/YouTube) for THIS stream slot
            // One count everywhere (viewer-totals.js): OpenVibe's own is the larger of the stored count and the open
            // players, as on the channel page and in the studio.
            const counts = await require('./viewer-totals').forStream(s);
            // getLiveStreams() selects s.* plus ms.stream_key, and this endpoint is public
            // (optionalAuth, no user required). Every sibling handler redacts the ingest keys
            // before responding; this one did not, so an anonymous GET returned the live ingest
            // key of every broadcasting channel — enough to take over their stream.
            // publicStream drops both ingest keys and the channel's home ZIP.
            // A channel bound to a robot: its stage game, live, over the card's picture (server/bot/embed.js).
            const stageLive = require('../bot/embed').stageLiveUrl(channel, s);
            return publicStream({
                ...s,
                channel: channel || null,
                viewer_count: counts.native,
                external_viewer_count: counts.external,
                ai_viewer_count: counts.ai,
                ai_counted: counts.ai === 0 || counts.total === counts.native + counts.external + counts.ai,
                total_viewer_count: counts.total,
                viewer_count_complete: counts.complete,
                viewer_counts: { native: counts.native, external: counts.external, ai: counts.ai, total: counts.total },
                ...(stageLive ? { stage_live: stageLive } : {}),
            });
        }));
        // The one view store's public numbers for the live cards (Media, GET /api/v1/views/counts), the same
        // refs and counts the channel page and player use; real numbers never appear on this public list.
        // Optional: Media gets a short bounded wait, and a restore drill makes no call at all.
        const countsByRef = {};
        if (!require('../drill').enabled && enriched.length) {
            try {
                const mc = require('../media-client');
                const chunks = [];
                for (let i = 0; i < enriched.length; i += 50) {
                    chunks.push(mc.viewCounts(enriched.slice(i, i + 50).map((x) => ({ service: 'live', kind: 'stream', id: String(x.id) })), { timeoutMs: VIEW_COUNTS_WAIT_MS }));
                }
                const results = await _boundedCounts(chunks, VIEW_COUNTS_WAIT_MS);
                for (const out of results) if (out) Object.assign(countsByRef, out);
            } catch { /* a card without a count */ }
        }
        for (const stream of enriched) {
            const c = countsByRef[`live:stream:${stream.id}`];
            stream.counts = c ? publicCounts(c) : null;
        }
        // Agent streams are their own row (the design's "Agents live", after people's streams). They are never in
        // `streams`: an agent's screen is not a person's channel going live.
        let agents = [];
        try {
            const rows = await require('../agent-streams/service').listPublic({ liveOnly: true, limit: 24 });
            agents = rows.map(require('../agent-streams/service').cardView);
        } catch { agents = []; }
        // For an operator (docs/media-plane.md): how many live streams a restart of Live now would cut; null unread.
        const restartCuts = await require('./restart-cuts').restartCuts().catch(() => null);
        // Always on (LIVE_RERUNS): channels playing their recordings again, a list of their own and never in `streams`.
        const reruns = require('../openre/reruns');
        const loops = reruns.on() ? { on_a_loop: await reruns.onALoop() } : {};
        res.json({ streams: enriched, agents, restart_cuts: restartCuts, ...loops });
    } catch (err) {
        console.error('[Streams] List error:', err.message);
        res.status(500).json({ error: 'Failed to list streams' });
    }
});

// ── Tags In Use (the browse filters) ─────────────────────────
// ── The Live Channels I Follow (the home's Following chip) ─────
// Ids only, of channels live right now that the signed-in viewer follows (Live's projection of Network's follows).
// Private: never cached by a browser or the edge.
router.get('/following', requireAuth, async (req, res) => {
    res.set('Cache-Control', 'private, no-store');
    try {
        const rows = await db.all(`SELECT DISTINCT s.user_id FROM streams s JOIN follows f ON f.streamer_id = s.user_id
            WHERE f.follower_id = ? AND s.is_live = 1 AND ${db.listedSql('s')}`, [req.user.id]);
        res.json({ user_ids: rows.map((r) => Number(r.user_id)) });
    } catch (err) {
        console.error('[Streams] Following error:', err.message);
        res.status(500).json({ error: 'Failed to read the channels you follow' });
    }
});

// Which of these ended streams may still be shown to everybody: { shown, hidden, unknown } (media-proxy/hidden-streams.js).
// OpenVibe.Network's feed asks for its cards ("Alex went live", "4 people watched Alex live"), so they leave with a
// recording that was deleted or is not public any more (the owner, 12-28: "These should prolly clear from feed when vod is
// deleted"). It says no more than /replay/<id> does: whether there is something to watch.
router.get('/shown', async (req, res) => {
    res.set('Cache-Control', 'no-store');
    const ids = String(req.query.ids || '').split(',').map((x) => x.trim()).filter(Boolean);
    if (!ids.length || ids.length > 100 || !ids.every((x) => /^\d{1,12}$/.test(x))) return res.status(400).json({ error: 'ids: 1 to 100 stream numbers, separated by commas' });
    try { res.json(await require('../media-proxy/hidden-streams').sort(ids.map(Number))); } catch (err) {
        console.warn('[Streams] which streams are shown:', err.message);
        res.status(503).json({ error: 'Try again' });
    }
});

// ── Is Each Announced Stream Still On (chat's "went live" lines) ─────
// 12-23 (the owner, a channel's chat): "went live" lines kept a red Watch for streams over for hours. → { streams:
// { id: { live: true } | { live: false, vod_id, settled } } }. vod_id is a public, finished recording with a length
// (Media asked now, never a cached public answer); settled means nothing more will change (the reconnect grace is
// over and Media answered), so the page stops asking. A stream that does not exist is left out; a failed read is
// a 500, never "over".
const STATE_IDS_MAX = 24;
const RESUME_GRACE_MS = 30 * 60 * 1000;
const NO_RECORDING_FINAL_MS = 3 * 60 * 60 * 1000;
router.get('/states', async (req, res) => {
    const ids = [...new Set(String(req.query.ids || '').split(',').map(Number).filter((n) => Number.isSafeInteger(n) && n > 0))].slice(0, STATE_IDS_MAX);
    if (!ids.length) return res.status(400).json({ error: 'No stream ids' });
    try {
        const rows = await db.getBroadcastLiveStates(ids);
        const ended = rows.filter((r) => !r.live).map((r) => r.id);
        let parts = new Map();
        if (ended.length) {
            try { parts = await require('../media-proxy/lookups').publicPartsForStreams(ended, { budgetMs: 1500, requireFresh: true }); } catch (err) {
                console.warn('[Streams] states recordings failed:', err.message);
            }
        }
        const streams = {};
        for (const r of rows) {
            if (r.live) { streams[r.id] = { live: true }; continue; }
            const got = parts.get(r.id);
            const vod = got ? got.find((v) => replayPartSeconds(v) > 0) : null;
            const endedMs = r.ended_at instanceof Date ? r.ended_at.getTime() : Date.parse(String(r.ended_at || '').replace(' ', 'T').replace(/(T\d\d:\d\d:\d\d(?:\.\d+)?)$/, '$1Z'));
            const since = Number.isFinite(endedMs) ? Date.now() - endedMs : Infinity;
            // A long broadcast's recording can take a while to finish, so "no recording" waits longer to be final.
            const settled = !!got && !parts.incomplete?.has(r.id) && since > (vod ? RESUME_GRACE_MS : NO_RECORDING_FINAL_MS);
            streams[r.id] = { live: false, vod_id: vod ? Number(vod.id) : null, settled };
        }
        res.set('Cache-Control', 'public, max-age=15');
        res.json({ streams });
    } catch (err) {
        console.error('[Streams] States error:', err.message);
        res.status(500).json({ error: 'Failed to read stream states' });
    }
});

router.get('/tags', async (req, res) => {
    try {
        // The tag set changes slowly and is the same for everyone (like the stream list, with a longer window).
        res.set('Cache-Control', 'public, max-age=60');
        const rows = await db.getStreamTagUsage();
        const counts = new Map();
        for (const row of rows) {
            const live = Number(row.is_live) === 1;
            const recent = Number(row.recent) === 1;
            for (const [tag, source] of streamTagSources(row)) {
                // Every tag listed here must be accepted back as ?tag=, so values outside the grammar
                // (for example the AI's "c++") stay out instead of becoming a chip that 400s.
                if (!TAG_FILTER_RE.test(tag)) continue;
                let entry = counts.get(tag);
                if (!entry) { entry = { tag, live: 0, recent: 0, source }; counts.set(tag, entry); }
                else if (entry.source !== source) entry.source = 'both';
                if (live) entry.live += 1;
                if (recent) entry.recent += 1;
            }
        }
        const tags = [...counts.values()]
            .sort((a, b) => b.live - a.live || b.recent - a.recent || (a.tag < b.tag ? -1 : a.tag > b.tag ? 1 : 0))
            .slice(0, 30);
        res.json({ tags });
    } catch (err) {
        console.error('[Streams] Tags error:', err.message);
        res.status(500).json({ error: 'Failed to list tags' });
    }
});

// ── List My Streams (all streams for current user) ───────────
router.get('/mine', requireAuth, async (req, res) => {
    try {
        const limit = Math.min(parseInt(req.query.limit || '50'), 200);
        const streams = await db.getStreamsByUserId(req.user.id, limit);
        // Destination peaks and this moment's places (12-16, the owner: viewers by destination): every stream
        // carries its per-platform peak; a live one also carries the current OpenRestream places, recorded as
        // peaks on the way through. Decorative next to the streams, so any failure just leaves them off.
        try {
            const peaks = await db.getDestinationPeaks(streams.map((s) => s.id));
            for (const s of streams) if (peaks[s.id]) s.destination_peaks = peaks[s.id];
            for (const s of streams.filter((x) => x.is_live)) {
                const c = await require('./viewer-totals').liveCounts(s).catch(() => null);
                if (!c) continue;
                s.ai_viewer_count = Math.max(0, Number(c.ai) || 0);
                s.ai_counted = c.aiCounted !== false;
                s.viewer_places = viewerPlaces({
                    native: Math.max(s.viewer_count || 0, c.sockets),
                    platforms: c.ext.breakdown || [],
                    ai: s.ai_viewer_count,
                    countAi: s.ai_counted,
                });
                s.total_viewer_count = s.viewer_places.total;
                s.viewer_count_complete = c.externalComplete;
                s.viewer_counts = { native: Math.max(s.viewer_count || 0, c.sockets), external: Number(c.ext && c.ext.total) || 0, ai: s.ai_viewer_count, total: s.total_viewer_count };
                const fresh = await db.getDestinationPeaks([s.id]);
                if (fresh[s.id]) s.destination_peaks = fresh[s.id];
            }
        } catch { /* peaks and places are extras on the list */ }
        // ?vods=1: the newest ended streams carry their public VOD (the Go Live page's "Your last streams" replays).
        if (req.query.vods === '1') {
            const ended = streams.filter((s) => !s.is_live).slice(0, 8);
            try { await require('../media-proxy/lookups').attachPublicVods(ended); } catch { /* the list still shows, without replays */ }
        }
        res.json({ streams });
    } catch (err) {
        console.error('[Streams] My streams error:', err.message);
        res.status(500).json({ error: 'Failed to list streams' });
    }
});

// ── Why OBS was refused (obs-refused.js): the signed-in streamer's own, for Go live and the dashboard ──
router.get('/obs-refused', requireAuth, async (req, res) => {
    try {
        res.set('Cache-Control', 'private, no-store');
        res.json({ refused: await require('./obs-refused').forAccount(req.user.id) });
    } catch (err) {
        console.error('[Streams] obs-refused error:', err.message);
        res.status(500).json({ error: 'Failed to read why OBS was refused' });
    }
});

// ── List Recently Ended Streams ──────────────────────────────
router.get('/recent', async (req, res) => {
    try {
        const limit = Math.min(parseInt(req.query.limit || '20'), 100);
        // Each stream's public VOD (id, thumbnail, duration) comes from OpenVibe.Media.
        const streams = await require('../media-proxy/lookups').attachPublicVods(await db.getRecentStreams(limit));
        const enriched = (await Promise.all(streams.map(async s => {
            const channel = await db.getChannelByUserId(s.user_id);
            return publicStream({ ...s, channel: channel || null });
        })));
        res.json({ streams: enriched });
    } catch (err) {
        console.error('[Streaming]', err.message);
        res.status(500).json({ error: 'Failed to list recent streams' });
    }
});

// ── Recently Online (grouped by user) ────────────────────────
// The card's numbers: every card carries all five, present or null, so the page lays them out the same.
const RECENT_FACT_KEYS = ['streams_this_week', 'hours_this_week', 'usual_time', 'days_in_a_row', 'last_stream_seconds'];
const RECENT_REPLAY_LOOKUP_LIMIT = 100;
const RECENT_FACT_REPLAY_LOOKUP_LIMIT = 60;
function replayPartSeconds(part) {
    const n = Number(part.duration_seconds ?? part.duration);
    return Number.isFinite(n) && n > 0 ? n : 0;
}
const RECENT_OVERVIEW_BUDGET_MS = 3000;
/**
 * user id → the overview row a card may show, or null for none stored. A streamer missing from the map shows no line
 * at all: their overview is withheld (a hidden stream, Media not answering in time, a failed read) or they hid it.
 */
async function recentOverviews(streamers) {
    const out = new Map();
    const ids = [...new Set(streamers.map(s => s.user_id).filter(Boolean))];
    if (!ids.length) return out;
    const hidden = require('../media-proxy/hidden-streams');
    await Promise.all(ids.map(async (uid) => {
        let timer;
        const late = new Promise((resolve) => { timer = setTimeout(() => resolve(undefined), RECENT_OVERVIEW_BUDGET_MS); });
        try {
            const ov = await Promise.race([hidden.overviewFor(uid), late]);
            if (ov) out.set(uid, ov);
            else if (ov === null && !(await db.getStreamerOverview(uid))) out.set(uid, null);
        } catch { /* withheld */ } finally { clearTimeout(timer); }
    }));
    // The switch is read last, after the waits above, so one flipped meanwhile still counts.
    try {
        const rows = await db.all(`SELECT user_id, ai_overview_pref, hide_ai_overview FROM channels WHERE user_id IN (${ids.map(() => '?').join(',')})`, ids);
        for (const c of rows) if (hidden.hidesOverview(c)) out.delete(c.user_id);
    } catch (err) {
        console.warn('[Streaming] recently-online overview settings failed:', err.message);
        out.clear();
    }
    return out;
}
router.get('/recently-online', async (req, res) => {
    try {
        const limit = Math.min(Math.max(parseInt(req.query.limit || '20', 10), 1), 100);
        const offset = Math.max(parseInt(req.query.offset || '0', 10), 0);
        const streamers = await db.getRecentlyOnlineStreamers(limit, offset);
        const total = await db.countRecentlyOnlineStreamers();
        // Their network subjects: each name wears what its person has equipped (12-15).
        await require('../auth/identity-sync').attachSubjects(streamers);
        // Parse the JSON aggregate column; sort managed streams by last_live_at desc
        for (const s of streamers) {
            try {
                const parsed = JSON.parse(s.managed_streams_json || '[]');
                // A stream that never had a slot is listed as the channel itself, so someone who streamed is never
                // "No streams" (Dreezy's first browser stream had no slot, 2026-10-18). Next to slots it is listed only
                // while it is live or what they streamed last (the account key, finditfixit): Go Live lists slots, and
                // a months-old account-key stream under them read as a slot nobody could find (owner, 2026-10-27).
                const loose = s.loose_stream_json ? JSON.parse(s.loose_stream_json) : null;
                const looseCurrent = loose && (!loose.last_live_at || !parsed.some(p => p.last_live_at && p.last_live_at >= loose.last_live_at));
                if (looseCurrent) parsed.push({ managed_stream_id: null, stream_id: loose.stream_id || null, slug: null, title: loose.title || null, protocol: null, last_live_at: loose.last_live_at || null, vod_thumbnail: null });
                // Sort by most recently live first; put null last
                s.managed_streams = parsed.sort((a, b) => {
                    if (!a.last_live_at && !b.last_live_at) return 0;
                    if (!a.last_live_at) return 1;
                    if (!b.last_live_at) return -1;
                    return a.last_live_at < b.last_live_at ? 1 : -1;
                });
            } catch { s.managed_streams = []; }
            delete s.managed_streams_json;
            delete s.loose_stream_json;
        }
        // VOD rows (and their thumbnails) live in OpenVibe.Media — the local SQL
        // can't join them, so batch-resolve the latest thumb per managed stream.
        try {
            const media = require('../media-client');
            const msIds = streamers.flatMap(s => (s.managed_streams || []).map(ms => ms.managed_stream_id)).filter(Boolean);
            if (msIds.length) {
                const out = await media.request('GET', '/vods/latest-thumbs', { query: { managed_stream_ids: msIds.join(',') }, timeoutMs: 5000 });
                const thumbs = out?.thumbs || {};
                for (const s of streamers) {
                    for (const ms of (s.managed_streams || [])) {
                        const t = thumbs[ms.managed_stream_id];
                        if (t && !ms.vod_thumbnail) {
                            ms.vod_thumbnail = media.publicUrl(t.thumbnail_url);
                            ms.picture_dark = typeof t.picture_dark === 'boolean' ? t.picture_dark : null;
                        }
                        // The recording the row's picture is from: the row opens its replay (with the chat in time).
                        if (t && t.vod_id && !ms.vod_id) ms.vod_id = t.vod_id;
                        if (t && t.audio_only != null && ms.audio_only == null) ms.audio_only = !!t.audio_only;
                    }
                }
            }
        } catch (err) {
            console.warn('[Streaming] recently-online thumb enrichment failed:', err.message);
        }
        // A slot-less entry's picture is its own stream's public recording (Media answers by stream id).
        try {
            const loose = streamers.flatMap(s => (s.managed_streams || []).filter(ms => ms.managed_stream_id == null && ms.stream_id && !ms.vod_thumbnail));
            if (loose.length) {
                const media = require('../media-client');
                const vods = await require('../media-proxy/lookups').publicVodsForStreams(loose.map(ms => ms.stream_id), { budgetMs: 3000 });
                loose.forEach((ms) => {
                    const v = vods.get(Number(ms.stream_id));
                    if (v) {
                        if (v.thumbnail_url) ms.vod_thumbnail = media.publicUrl(v.thumbnail_url);
                        ms.picture_dark = typeof v.picture_dark === 'boolean' ? v.picture_dark : null;
                    }
                    if (v && v.id) ms.vod_id = v.id;
                    if (v && v.audio_only != null && ms.audio_only == null) ms.audio_only = !!v.audio_only;
                });
            }
        } catch (err) {
            console.warn('[Streaming] recently-online slot-less thumbnails failed:', err.message);
        }
        // Who on this page is live right now: the card says so (and which slot), instead of "last online 22h ago".
        try {
            const ids = streamers.map(s => s.user_id).filter(Boolean);
            if (ids.length) {
                const live = await db.all(`SELECT id, user_id, managed_stream_id, title, started_at, viewer_count, thumbnail_url FROM streams s
                    WHERE is_live = 1 AND ${db.listedSql('s')} AND user_id IN (${ids.map(() => '?').join(', ')}) ORDER BY started_at DESC`, ids);
                for (const s of streamers) {
                    const mine = live.filter(l => l.user_id === s.user_id);
                    if (!mine.length) continue;
                    s.live = { started_at: mine[0].started_at, viewer_count: mine.reduce((n, l) => n + (Number(l.viewer_count) || 0), 0), title: mine[0].title || null };
                    for (const ms of (s.managed_streams || [])) {
                        const l = mine.find(x => (ms.managed_stream_id == null ? x.managed_stream_id == null
                            : x.managed_stream_id != null && Number(x.managed_stream_id) === Number(ms.managed_stream_id)));
                        if (l) { ms.is_live = true; ms.live_started_at = l.started_at; if (l.thumbnail_url) ms.live_thumbnail = l.thumbnail_url; }
                    }
                    // The live slot leads the card's list.
                    s.managed_streams.sort((a, b) => (b.is_live ? 1 : 0) - (a.is_live ? 1 : 0));
                }
            }
        } catch (err) { console.warn('[Streaming] recently-online live status failed:', err.message); }
        // The facts and two stream rows come from actual Live stream history, not saved channel slots.
        const ids = streamers.map(s => s.user_id).filter(Boolean);
        if (ids.length) {
            const rows = await db.all(`SELECT * FROM (
                SELECT id,user_id,title,started_at,ended_at,duration_seconds,thumbnail_url,managed_stream_id,is_live,replay_removed_by,media_seen_at,
                    ROW_NUMBER() OVER (PARTITION BY user_id ORDER BY started_at DESC) AS history_rank
                FROM streams s WHERE user_id IN (${ids.map(() => '?').join(',')}) AND started_at IS NOT NULL AND COALESCE(is_nsfw,0)=0 AND ${db.listedSql('s')}
            ) history WHERE history_rank <= 40`, ids);
            const summarize = require('../home/recent-facts').summarizeHistory;
            const history = new Map();
            for (const r of rows) {
                if (!history.has(r.user_id)) history.set(r.user_id, []);
                history.get(r.user_id).push(r);
            }
            const now = Date.now();
            for (const s of streamers) {
                s.recent_facts = summarize(history.get(s.user_id), now);
                for (const k of RECENT_FACT_KEYS) if (s.recent_facts[k] === undefined) s.recent_facts[k] = null;
            }
            // Each row is its own stream's recording, asked of Media by stream id. Rows used to take their slot's
            // newest recording, so two streams on one slot showed one picture and both opened it (Maticus,
            // 2026-11-17: a 9:34 and a 6:07 stream Media had refused to record, the disk being full, both opened
            // the 32-second part of the first). Parts are summed; Media's "none" is said; not knowing claims nothing.
            const ended = new Set(streamers.flatMap(s => s.recent_facts.streams.filter(h => !h.is_live).map(h => Number(h.id)))
                .slice(0, RECENT_REPLAY_LOOKUP_LIMIT));
            // Put visible tiles first, then recent missing stamps across all cards. Do not grow this request's queue
            // with all 40 rows per user. IDs not verified within the cap/deadline remain unknown, not zero.
            const extraIds = rows.filter(r => !r.is_live && r.media_seen_at === null && !ended.has(Number(r.id)))
                .sort((a, b) => a.history_rank - b.history_rank)
                .slice(0, Math.min(RECENT_FACT_REPLAY_LOOKUP_LIMIT, RECENT_REPLAY_LOOKUP_LIMIT - ended.size))
                .map(r => Number(r.id));
            for (const id of extraIds) ended.add(id);
            let parts = new Map();
            if (ended.size) {
                try { parts = await require('../media-proxy/lookups').publicPartsForStreams([...ended], { budgetMs: 3000, requireFresh: true }); } catch (err) {
                    console.warn('[Streaming] recently-online recordings failed:', err.message);
                }
            }
            const media = require('../media-client');
            for (const s of streamers) {
                const recordedIds = new Set();
                let incomplete = false;
                for (const row of history.get(s.user_id) || []) {
                    if (row.is_live || row.media_seen_at !== null) continue;
                    const confirmed = parts.get(Number(row.id));
                    if (confirmed?.some(v => replayPartSeconds(v) > 0)) recordedIds.add(Number(row.id));
                    else if (!confirmed || parts.incomplete?.has(Number(row.id))) incomplete = true;
                }
                for (const h of s.recent_facts.streams) {
                    h.vod_id = null;
                    h.audio_only = null;
                    h.picture_dark = null;
                    h.recorded = null;
                    h.recorded_seconds = null;
                    h.didnt_start = false;
                    // While live the stream's capture still exists and is its picture. After, streams.thumbnail_url
                    // is that deleted capture (owner, 2026-11-10: every replay row named a 404 or a 1×1 pixel), so
                    // an ended row pictures its recording or nothing, and the page marks it.
                    if (h.is_live) continue;
                    h.thumbnail_url = null;
                    const list = parts.get(Number(h.id));
                    if (!list) continue;
                    const partial = parts.incomplete?.has(Number(h.id));
                    // A positive-length finished public part disproves a missing ingest stamp, even if it rounds to
                    // 0 seconds on the card. The first page proves presence, never absence or a partial final duration.
                    const playable = list.find(v => replayPartSeconds(v) > 0);
                    if (partial && !playable) continue;
                    h.recorded = list.length > 0;
                    // Recorded, then the replay deleted (migration 0044): the card says so instead of "Not recorded".
                    if (!list.length && h.replay_removed_by) h.replay_removed = h.replay_removed_by;
                    h.recorded_seconds = partial ? null : Math.round(list.reduce((n, v) => n + replayPartSeconds(v), 0));
                    h.didnt_start = h.media_seen_at === null && !playable;
                    if (!list.length || h.didnt_start) continue;
                    const vod = h.media_seen_at === null || partial ? playable : list[0];
                    h.vod_id = vod.id;
                    const pic = list.find(v => v.thumbnail_url);
                    h.thumbnail_url = pic ? media.publicUrl(pic.thumbnail_url) : null;
                    // The visible thumbnail can be from a later part than the replay's opening part.
                    // If there is no thumbnail, the fallback would be generated from the opening part.
                    const picture = pic || vod;
                    h.picture_dark = typeof picture.picture_dark === 'boolean' ? picture.picture_dark : null;
                    h.audio_only = vod.audio_only != null ? !!vod.audio_only : null;
                }
                if (incomplete) {
                    // Unknown is preferable to a fabricated lower total/streak when an eligible recording could
                    // not be checked. Suppress the facts, not independently verified tiles.
                    for (const k of RECENT_FACT_KEYS) s.recent_facts[k] = null;
                } else if (recordedIds.size) {
                    const corrected = summarize(history.get(s.user_id), now, recordedIds);
                    for (const k of RECENT_FACT_KEYS) s.recent_facts[k] = corrected[k] ?? null;
                }
            }
        }
        // The card's overview is the one the channel page shows: what hiddenStreams.overviewFor allows (nothing while
        // it may tell of a stream that is hidden now), and nothing when the streamer hid their AI overview.
        const allowed = await recentOverviews(streamers);
        // Every card carries the same numbers, present or null, and its line in the one channel shape
        // (stored lines the job has not rewritten yet are shaped here).
        const { shapeChannelLine, humanLine } = require('../ai/channel-line');
        for (const s of streamers) {
            if (!s.recent_facts) { s.recent_facts = { streams: [] }; for (const k of RECENT_FACT_KEYS) s.recent_facts[k] = null; }
            const ov = allowed.get(s.user_id);
            s.ai_overview = ov === undefined ? null : (ov && ov.overview) || null;
            s.ai_overview_short = ov === undefined ? null : (ov && ov.overview_short) || null;
            if (ov === undefined) continue;
            try {
                // The AI's own line when it is stored (ask 363), else the overview in the one shape.
                const names = { username: s.username, displayName: s.display_name };
                s.ai_overview_short = humanLine(s.ai_overview_short, names) || shapeChannelLine({ ...names, overview: s.ai_overview || s.ai_overview_short });
            } catch { /* the stored line stands */ }
        }
        res.json({ streamers, total, limit, offset, hasMore: offset + streamers.length < total });
    } catch (err) {
        console.error('[Streaming]', err.message);
        res.status(500).json({ error: 'Failed to list recently online' });
    }
});

// ── Recent VODs ──────────────────────────────────────────────
router.get('/recent-vods', async (req, res) => {
    try {
        const limit = Math.min(Math.max(parseInt(req.query.limit || '12', 10), 1), 48);
        const offset = Math.max(parseInt(req.query.offset || '0', 10), 0);
        const media = require('../media-client');
        // whole: a broadcast recorded in parts is one card with the whole length (iZoR_One's 3058 read 14:46 of 32:15).
        const r = await media.listVods({ limit, offset }, { whole: true }).catch(() => null);
        const vods = r?.vods || (Array.isArray(r) ? r : []);
        for (const v of vods) {
            if (v && v.user_id != null && !v.username) {
                const u = await db.getUserById(v.user_id);
                if (u) { v.username = u.username; v.display_name = u.display_name; v.avatar_url = u.avatar_url; }
            }
            if (v && v.id != null && (!v.ai_overview_short || !v.ai_overview)) {
                try {
                    const s = await db.get('SELECT ai_overview_short, ai_overview FROM vod_ai_state WHERE vod_id = ?', [v.id]);
                    if (s && s.ai_overview_short && !v.ai_overview_short) v.ai_overview_short = s.ai_overview_short;
                    if (s && s.ai_overview && !v.ai_overview) v.ai_overview = s.ai_overview;
                } catch { /* */ }
            }
        }
        for (const v of vods) takeViews(v);
        const total = r?.total ?? vods.length;
        res.json({ vods, total, limit, offset, hasMore: offset + vods.length < total });
    } catch (err) {
        console.error('[Streaming]', err.message);
        res.status(500).json({ error: 'Failed to list recent VODs' });
    }
});

/* Voice channels and stream group calls are OpenVibe.Chat's: nginx sends /api/streams/voice-channels…
   and /api/streams/:id/call there. Live only tells Chat when a stream's call starts or ends (./calls-authority.js). */

// ── Broadcast Settings ──────────────────────────────────────
router.get('/broadcast-settings', requireAuth, async (req, res) => {
    try {
        const managedStreamId = req.query.managed_stream_id ? parseInt(req.query.managed_stream_id) : null;
        if (managedStreamId) {
            const settings = await db.getManagedStreamBroadcastSettings(managedStreamId, req.user.id);
            return res.json({ settings, managed_stream_id: managedStreamId });
        }
        // Fallback: return defaults when no managed stream specified
        res.json({
            settings: {},
        });
    } catch (err) {
        console.error('[Streaming] broadcast-settings error:', err.message);
        res.status(500).json({ error: 'Failed to get broadcast settings' });
    }
});

router.put('/broadcast-settings', requireAuth, async (req, res) => {
    try {
        const managedStreamId = req.body.managed_stream_id ? parseInt(req.body.managed_stream_id) : null;
        if (!managedStreamId) {
            return res.status(400).json({ error: 'managed_stream_id is required' });
        }
        const managed = await db.getManagedStreamById(managedStreamId);
        if (!managed || managed.user_id !== req.user.id) {
            return res.status(403).json({ error: 'Not your managed stream' });
        }
        const settings = req.body.settings || {};
        await db.updateManagedStreamBroadcastSettings(managedStreamId, req.user.id, settings);
        res.json({ settings, managed_stream_id: managedStreamId });
    } catch (err) {
        console.error('[Streaming] broadcast-settings save error:', err.message);
        res.status(500).json({ error: 'Failed to save broadcast settings' });
    }
});

// ── Channel Stream Resolution ────────────────────────────────
// Resolve a managed stream ref (slug or ID) to the currently live session for a channel.
// Used by the SPA to deep-link /@username/:managedStreamRef to the correct live stream.
router.get('/channel/:username/resolve/:ref', optionalAuth, async (req, res) => {
    try {
        const username = req.params.username.replace(/^@/, '');
        const ref = req.params.ref;
        const channel = await db.getChannelByUsername(username);
        if (!channel) return res.status(404).json({ error: 'Channel not found' });

        // Resolve the ref to a managed stream
        const managed = await db.getManagedStreamByIdOrSlug(channel.user_id, ref);
        if (!managed) return res.status(404).json({ error: 'Managed stream not found' });
        // An unlisted slot answers its streamer (or staff), or a ref that opens it: its name. Its number counts up, so
        // answering by it would tell the name (and the live stream) to anyone counting.
        if (managed.unlisted
            && !(req.user && (Number(req.user.id) === Number(managed.user_id) || require('../auth/permissions').isStaff(req.user)))
            && !db.unlistedSlotOpens(managed, ref)) {
            return res.status(404).json({ error: 'Managed stream not found' });
        }
        // A private or unlisted agent stream's slot is its own page's (/agent/ags_…): its number tells nobody else its title.
        if (managed.kind === 'agent' && await db.isSlotHidden(managed.id)
            && !(req.user && (Number(req.user.id) === Number(managed.user_id) || require('../auth/permissions').isStaff(req.user)))) {
            return res.status(404).json({ error: 'Managed stream not found' });
        }

        // Find a live session linked to this managed stream
        const liveStreams = await db.getLiveStreamsByUserId(channel.user_id);
        const liveSession = liveStreams.find(s => s.managed_stream_id === managed.id);

        res.json({
            managed_stream: {
                id: managed.id,
                slug: managed.slug,
                title: managed.title,
                protocol: managed.protocol,
            },
            live_stream_id: liveSession?.id || null,
            is_live: !!liveSession,
        });
    } catch (err) {
        console.error('[Streaming] resolve error:', err.message);
        res.status(500).json({ error: 'Failed to resolve stream' });
    }
});

// ── Managed Stream CRUD ──────────────────────────────────────

// ✨ Suggest on the go-live card: three titles for the slot's next stream (title-ideas.js).
require('./title-ideas').mount(router, { requireAuth, db });
// Keep the old settings and public history when v2 is off; the dark node rejects v2 writes.
const managedTitleRoutes = require('./managed-title-routes');
const managedTitleV2 = managedTitleRoutes.enabled();
const titleRollout = require('./auto-title-v2-rollout');
managedTitleRoutes.mount(router, { requireAuth, db, v2: managedTitleV2 });
require('./auto-title').mount(router, { requireAuth, staffMayModerate, legacyManaged: !managedTitleV2 || titleRollout.pilot() });
const manualTitles = require('./manual-title-write').createManualTitleWrites({ db });

// Get past stream sessions for a managed stream (workspace history panel)
router.get('/managed/:managedStreamId/history', requireAuth, async (req, res) => {
    const managedStreamId = parseInt(req.params.managedStreamId);
    if (!Number.isFinite(managedStreamId)) return res.status(400).json({ error: 'Invalid ID' });
    try {
        const sessions = await db.getStreamHistoryByManagedStream(managedStreamId, req.user.id);
        // Each session's VOD comes from OpenVibe.Media; only asked when the slot has sessions of this user.
        const vods = sessions.length ? await require('../media-proxy/lookups').vodsForManagedStream(managedStreamId) : new Map();
        for (const s of sessions) {
            const v = vods.get(Number(s.id));
            s.vod_id = v ? v.id : null;
            s.vod_file_path = v ? (v.file_path || null) : null;
        }
        res.json({ sessions });
    } catch (err) {
        console.error('[ManagedStreams] History error:', err.message);
        res.status(500).json({ error: 'Could not load history' });
    }
});

// ── Get full managed stream profile (structured fields + broadcast settings blob) ──
// Returned to the workspace panel for a single round-trip load.
router.get('/managed/:managedStreamId/profile', requireAuth, async (req, res) => {
    const managedStreamId = parseInt(req.params.managedStreamId);
    if (!Number.isFinite(managedStreamId)) return res.status(400).json({ error: 'Invalid ID' });
    try {
        const ms = await db.getManagedStreamById(managedStreamId);
        if (!ms) return res.status(404).json({ error: 'Managed stream not found' });
        if (ms.user_id !== req.user.id) return res.status(403).json({ error: 'Not your managed stream' });

        const broadcastSettings = await db.getManagedStreamBroadcastSettings(managedStreamId, req.user.id);
        const { whipUrlBase, whipUrlSource, whipUrlWarning } = resolveWhipUrlBase(config, req);

        // Do NOT expose stream_key to the broader response — return it in a dedicated key
        // so the caller can display/copy it in the authenticated UI.
        const { stream_key: streamKey, ...msPublic } = ms;

        // Slot-level restream destinations (on OpenRestream for a person whose restreams go there: server/openre/destinations.js)
        const restreamDestinations = await (await require('../openre/destinations').forUser(req.user.id)).ofSlot(managedStreamId);

        const rtmpHost = config.rtmp.host || (() => {
            try { return new URL(config.baseUrl).hostname; } catch { return req.hostname; }
        })();
        const rtmpUrl = `rtmp://${rtmpHost}:${config.rtmp.publicPort}/live`;

        const body = {
            managed_stream: msPublic,
            stream_key: streamKey,
            broadcast_settings: broadcastSettings,
            whip_url_base: whipUrlBase,
            whip_url_source: whipUrlSource,
            whip_url_warning: whipUrlWarning,
            rtmp_url: rtmpUrl,
            restream_destinations: restreamDestinations,
        };
        // OpenRestream ingests this slot: its RTMP/WHIP/JSMPEG servers and key come from OpenRestream (the key
        // is only ever shown by Regenerate), and Live's WHIP base is withheld: Live refuses that
        // publish. Slots on Live's own ingest get exactly the response above.
        if (openreAuthority.authorityOf(ms) === 'openre') {
            const subject = await require('../auth/identity-sync').subjectOf(ms.user_id);
            Object.assign(body, { stream_key: null, whip_url_base: null, whip_url_source: null, whip_url_warning: null }, await openreAuthority.ingestFor(ms, subject).catch((err) => ({
                ingest_authority: 'openre', stream_key_managed_by: 'openre', rtmp_url: null, whip_url: null, jsmpeg_url: null, stream_key_hint: `OpenRe.Stream is unreachable (${err.message})`,
                recording_mode: null, recording_visibility: null,
            })));
        }
        res.json(body);
    } catch (err) {
        console.error('[ManagedStreams] Profile error:', err.message);
        res.status(500).json({ error: 'Could not load profile' });
    }
});

// The AI card on Go live for someone who has never streamed (./ai-intro.js). A read that fails shows no card.
router.get('/ai-intro', requireAuth, async (req, res) => {
    res.set('Cache-Control', 'private, no-store');
    try { res.json({ show: await require('./ai-intro').shouldShow(req.user.id) }); } catch (err) {
        console.warn('[AiIntro] read failed:', err.message);
        res.status(503).json({ show: false, error: 'Could not check that now' });
    }
});
router.post('/ai-intro/done', requireAuth, async (req, res) => {
    try { await require('./ai-intro').done(req.user.id); res.json({ ok: true }); } catch (err) {
        console.warn('[AiIntro] save failed:', err.message);
        res.status(503).json({ error: 'Could not save that now' });
    }
});

// List own managed streams
// ── Setup progress: everything a streamer can set up, and what they have done ─────────────
// Drives the Go Live setup hub and the home page's "next up" button. Every check is wrapped so
// a missing table or column just reads as "not done" instead of breaking the hub.
router.get('/setup-progress', requireAuth, async (req, res) => {
    const uid = req.user.id;
    const safe = async (fn, d) => { try { const v = await fn(); return v == null ? d : v; } catch { return d; } };
    const slots = await safe(async () => await db.getManagedStreamsByUserId(uid), []);
    const sessions = await safe(async () => (await db.get('SELECT COUNT(*) AS n FROM streams WHERE user_id = ?', [uid])).n, 0);
    const restreams = await safe(async () => (await (await require('../openre/destinations').forUser(uid)).ofUser(uid)).length, 0);
    const user = await safe(async () => await db.getUserById(uid), {}) || {};
    const channel = await safe(async () => await db.getChannelByUserId(uid), {}) || {};
    const emotes = await moderation.getEmoteCount(uid).catch(() => 0);
    const sounds = (await chatReads.soundCount(uid).catch(() => 0)) || 0;
    const goals = await safe(async () => (await db.get('SELECT COUNT(*) AS n FROM donation_goals WHERE user_id = ? AND is_active = 1', [uid])).n, 0);
    const powerchat = await safe(async () => !!await db.get('SELECT 1 FROM powerchat_connections WHERE user_id = ? LIMIT 1', [uid]), false);
    const followers = await require('../social/network-follows').followerCount(uid).catch(() => 0);
    let panels = 0; try { const p = channel.panels ? JSON.parse(channel.panels) : []; panels = Array.isArray(p) ? p.length : 0; } catch { panels = 0; }
    const offline = !!(channel.offline_screen_type && channel.offline_screen_type !== 'none');
    const methodSet = slots.some(sl => !!sl.streaming_method);
    // Second wave of tasks. Each one is a real feature with a real table behind it, so nothing on
    // the list can be permanently unreachable — a task that can never be ticked would park every
    // streamer below 100% forever.
    // Chat owns channel_moderators and channel_moderation_settings (roadmap T3).
    const channelMod = channel.id ? await moderation.getChannelModeration(channel.id).catch(() => null) : null;
    const mods = channelMod ? channelMod.moderator_ids.length : 0;
    const robot = await safe(async () => !!((await db.getChannelByUserId(uid)) || {}).bot_robot_id, false);
    const aibot = await safe(async () => (await db.get('SELECT COUNT(*) AS n FROM channel_ai_bots WHERE channel_user_id = ?', [uid])).n, 0);
    // Pastes live in OpenVibe.Community: the person's own count, unlisted and private included.
    const pastes = await require('../media-proxy/lookups').countUserPastes(user && user.id ? user : null, { hidden: 'owner' });
    const requests = await safe(async () => !!await db.get('SELECT 1 FROM media_request_settings WHERE user_id = ? LIMIT 1', [uid]), false);
    // A saved settings row carries updated_at; Chat's defaults (no row) do not.
    const modRules = !!(channelMod && channelMod.settings.updated_at);
    const tasks = [
        { id: 'slot', group: 'Stream', title: 'Create your stream slot', why: 'Your show gets its own key, settings, VODs and restreams.', done: slots.length > 0, count: slots.length },
        { id: 'method', group: 'Stream', title: 'Choose how you stream', why: 'Browser, OBS over RTMP, or OBS over WHIP.', done: methodSet },
        { id: 'restream', group: 'Stream', title: 'Mirror to another platform', why: 'Twitch, YouTube, Kick or any RTMP — all at once.', done: restreams > 0, count: restreams },
        { id: 'golive', group: 'Stream', title: 'Go live for the first time', why: 'Nothing teaches like the first ten minutes.', done: sessions > 0, count: sessions },
        { id: 'profile', group: 'Look & feel', title: 'Avatar and bio', why: 'First thing people see on your channel and in chat.', done: !!(user.avatar_url && String(user.bio || '').trim()) },
        { id: 'offline', group: 'Look & feel', title: 'Offline screen', why: 'What visitors see when you are not live — image, video or your own HTML.', done: offline },
        { id: 'emote', group: 'Look & feel', title: 'Upload a custom emote', why: 'Your chat, your inside jokes. Animated works too.', done: emotes > 0, count: emotes },
        { id: 'sound', group: 'Look & feel', title: 'Add a sound command', why: 'Viewers type !boom and your stream plays it.', done: sounds > 0, count: sounds },
        { id: 'goal', group: 'Community & money', title: 'Set a donation goal', why: 'A visible target turns tips into a team effort.', done: goals > 0, count: goals },
        { id: 'powerchat', group: 'Community & money', title: 'Connect PowerChat for real tips', why: 'Card and crypto tips with on-stream alerts.', done: powerchat },
        { id: 'panels', group: 'Community & money', title: 'Fill in your About panels', why: 'Links, schedule, rules — the stuff under the player.', done: panels > 0, count: panels },
        { id: 'share', group: 'Grow', title: 'Get your first follower', why: 'Share your channel link; followers get pinged when you go live.', done: followers > 0, count: followers },
        // `go` is where the task lives when it has no guided journey of its own — the hub and the
        // home quest fall back to navigating there rather than silently doing nothing on click.
        { id: 'mods', group: 'Community & money', title: 'Add a moderator', why: 'Someone you trust watching chat while you stream.', done: mods > 0, count: mods, go: '/dashboard' },
        { id: 'requests', group: 'Community & money', title: 'Open media requests', why: 'Viewers spend OpenCoins to queue clips and tracks on your stream.', done: requests, go: '/dashboard' },
        { id: 'moderation', group: 'Community & money', title: 'Set your chat rules', why: 'Slow mode, followers-only and emote-only, tuned how you want them.', done: modRules, go: '/dashboard' },
        { id: 'robot', group: 'Build & mod', title: 'Connect a robot', why: 'Pair a robot on OpenVibe.Bot and bind it to your channel: its panel shows under your stream and chat can drive it.', done: robot, go: 'https://openvibe.bot/robots/new' },
        { id: 'aibot', group: 'Build & mod', title: 'Add an AI chat regular', why: 'Keeps an empty chat warm and answers the usual questions.', done: aibot > 0, count: aibot, go: '/dashboard' },
        { id: 'paste', group: 'Build & mod', title: 'Publish a paste', why: 'Share code, configs or notes from your stream — they get their own page.', done: pastes > 0, count: pastes, go: '/pastes' },
    ];
    const done = tasks.filter(t => t.done).length;
    const next = tasks.find(t => !t.done) || null;
    // A task done for the first time is recorded once, with live.setup.task_completed for OpenVibe.Quest. The hub
    // answers even when that fails: the next visit records it.
    await require('./setup-progress').record(uid, tasks).catch((err) => console.warn('[SetupProgress] record failed:', err.message));
    res.set('Cache-Control', cache.htmlHeaders({ private: true }));
    res.json({ tasks, done, total: tasks.length, next, username: user.username });
});

router.get('/managed', requireAuth, async (req, res) => {
    try {
        const managed = await db.getManagedStreamsByUserId(req.user.id);
        const limit = await db.getManagedStreamLimit(req.user);
        // An account with no limit answers limit null and unlimited true (JSON has no Infinity).
        // chat_moments_offered: the server's LIVE_CHAT_MOMENTS switch; Go live shows the slot's own switch only with it on.
        res.json({ managed_streams: managed.map(openreAuthority.serializeSlot), limit: Number.isFinite(limit) ? limit : null, unlimited: !Number.isFinite(limit), chat_moments_offered: require('../ai/chat-moments').serverOn(),
            everybody_plays_offered: require('../polls/routes').on(), raid_offered: require('../raid/routes').on(),
            encoder_captions_offered: await require('../ai/encoder-captions').offered() });
    } catch (err) {
        console.error('[ManagedStreams] List error:', err.message);
        res.status(500).json({ error: 'Failed to list managed streams' });
    }
});

// Create a managed stream
router.post('/managed', requireAuth, async (req, res) => {
    try {
        const limit = await db.getManagedStreamLimit(req.user);
        const count = await db.countManagedStreamsByUser(req.user.id);
        if (count >= limit) {
            return res.status(403).json({ error: `Managed stream limit reached (${limit})` });
        }

        const title = cleanText(req.body.title, { maxLength: MAX_TITLE_LENGTH }) || 'Untitled Stream';
        const description = cleanText(req.body.description, { maxLength: MAX_DESCRIPTION_LENGTH, allowEmpty: true }) || '';
        const category = cleanText(req.body.category, { maxLength: MAX_CATEGORY_LENGTH }) || null;   // empty = let the AI infer it from the stream
        const protocol = cleanProtocol(req.body.protocol) || 'webrtc';
        const is_nsfw = cleanBooleanFlag(req.body.is_nsfw);
        const labels = hasOwn(req.body, 'labels') ? contentLabels.parseLabels(req.body.labels) : [];
        if (labels === null) return res.status(400).json({ error: 'Invalid labels' });
        let slug = req.body.slug ? req.body.slug.trim().toLowerCase() : null;

        if (slug) {
            if (!db.isValidManagedStreamSlug(slug)) {
                return res.status(400).json({ error: 'Invalid slug. Must be 2-32 chars, start with a letter, alphanumeric/hyphens/underscores only, not purely numeric.' });
            }
            if (await db.isManagedStreamSlugTaken(req.user.id, slug)) {
                return res.status(409).json({ error: 'Slug already in use for your account' });
            }
        }

        const channel = await db.ensureChannel(req.user.id);

        // Generate unique stream key for this managed stream
        const crypto = require('crypto');
        const stream_key = crypto.randomBytes(20).toString('hex');

        const result = await db.createManagedStream({
            user_id: req.user.id,
            channel_id: channel.id,
            slug,
            title,
            description,
            category,
            protocol,
            streaming_method: cleanText(req.body.streaming_method, { maxLength: 20 }) || null,
            stream_key,
            is_nsfw,
            content_labels: contentLabels.shape(labels),
        });

        const managedStream = await db.getManagedStreamById(result.lastInsertRowid);
        res.status(201).json({ managed_stream: managedStream });
    } catch (err) {
        console.error('[ManagedStreams] Create error:', err.message);
        res.status(500).json({ error: 'Failed to create managed stream' });
    }
});

// Update a managed stream
// The streamer's own robots on OpenVibe.Bot, for Go live's "Robot on this stream" (12-12): Bot's list for the signed-in
// streamer's own subject (Network grant bot.robot.read), and the channel's robot. 404 with LIVE_BOT_EMBED off.
router.get('/my-robots', requireAuth, async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const embed = require('../bot/embed');
    if (!embed.enabled()) return res.status(404).json({ error: 'Not found' });
    try {
        const channel = await db.getChannelByUserId(req.user.id);
        const channelRobot = channel && embed.validRobotId(channel.bot_robot_id) ? channel.bot_robot_id : null;
        const subject = await require('../auth/identity-sync').subjectOf(req.user.id);
        let robots = [];
        let reachable = true;
        if (subject) {
            try { robots = await require('../bot/bot-client').robotsOf(subject); } catch { reachable = false; }
        }
        // The channel's robot stays pickable even when Bot is unreachable or it belongs to someone else.
        if (channelRobot && !robots.some((r) => r.id === channelRobot)) robots.unshift({ id: channelRobot, name: null });
        res.json({ robots, channel_robot_id: channelRobot, bot_reachable: reachable });
    } catch (err) {
        console.error('[BotEmbed] my-robots error:', err.message);
        res.status(500).json({ error: 'Could not list your robots' });
    }
});

router.put('/managed/:id', requireAuth, async (req, res) => {
    try {
        const msId = parseInt(req.params.id);
        const ms = await db.getManagedStreamById(msId);
        if (!ms) return res.status(404).json({ error: 'Managed stream not found' });
        if (ms.user_id !== req.user.id && !await staffMayModerate(req.user, ms.user_id)) {
            return res.status(403).json({ error: 'Not your managed stream' });
        }

        const fields = {};
        if (hasOwn(req.body, 'title')) {
            fields.title = cleanText(req.body.title, { maxLength: MAX_TITLE_LENGTH });
            if (fields.title === null) return res.status(400).json({ error: 'Invalid title' });
        }
        if (hasOwn(req.body, 'description')) {
            fields.description = cleanText(req.body.description, { maxLength: MAX_DESCRIPTION_LENGTH, allowEmpty: true });
            if (fields.description === null) return res.status(400).json({ error: 'Invalid description' });
        }
        if (hasOwn(req.body, 'category')) {
            // Empty or null = Auto (the AI decides from the stream; the Go Live page has no picker any more).
            if (req.body.category == null || String(req.body.category).trim() === '') fields.category = null;
            else {
                fields.category = cleanText(req.body.category, { maxLength: MAX_CATEGORY_LENGTH });
                if (fields.category === null) return res.status(400).json({ error: 'Invalid category' });
            }
        }
        if (hasOwn(req.body, 'protocol')) {
            fields.protocol = cleanProtocol(req.body.protocol);
            if (fields.protocol === null) return res.status(400).json({ error: 'Invalid protocol' });
        }
        if (hasOwn(req.body, 'is_nsfw')) {
            fields.is_nsfw = cleanBooleanFlag(req.body.is_nsfw) ? 1 : 0;
        }
        if (hasOwn(req.body, 'tags')) {
            fields.tags = cleanTags(req.body.tags);
            if (fields.tags === null) return res.status(400).json({ error: 'Invalid tags' });
        }
        if (hasOwn(req.body, 'labels')) {
            // The creator's labels (L1): applied to the slot and its live session; a confirmed suggestion leaves
            // the suggested list. Labels never hide anything here; the viewer's Network prefs decide.
            const labels = contentLabels.parseLabels(req.body.labels);
            if (labels === null) return res.status(400).json({ error: 'Invalid labels' });
            fields.content_labels = contentLabels.confirmed(ms.content_labels, labels);
        }
        // Mature (is_nsfw) and the 18+ label are one setting (12-12, the owner's slot had 18+ while Mature said off):
        // a save that changes one sets the other to match.
        const adult = adultAfter(ms, hasOwn(req.body, 'is_nsfw') ? fields.is_nsfw : undefined, fields.content_labels);
        if (adult !== null) {
            fields.is_nsfw = adult ? 1 : 0;
            const now = contentLabels.labelsOf(fields.content_labels ? { content_labels: fields.content_labels } : ms);
            if (now.labels.includes('18+') !== adult) {
                fields.content_labels = contentLabels.confirmed(fields.content_labels || ms.content_labels,
                    adult ? [...now.labels, '18+'] : now.labels.filter((l) => l !== '18+'));
            }
        }
        if (hasOwn(req.body, 'pip_source_msid')) {
            // null / '' clears the overlay. Anything else must be one of this user's own
            // slots and must not be this slot, which would ask the player to render a
            // stream inside itself.
            const raw = req.body.pip_source_msid;
            if (raw === null || raw === '' || raw === undefined) {
                fields.pip_source_msid = null;
            } else {
                const srcId = parseInt(raw, 10);
                if (!Number.isFinite(srcId)) return res.status(400).json({ error: 'Invalid pip_source_msid' });
                if (srcId === msId) return res.status(400).json({ error: 'A slot cannot be its own picture-in-picture camera' });
                const src = await db.getManagedStreamById(srcId);
                if (!src) return res.status(404).json({ error: 'Picture-in-picture slot not found' });
                if (src.user_id !== ms.user_id) return res.status(403).json({ error: 'That slot belongs to someone else' });
                fields.pip_source_msid = srcId;
            }
        }
        if (hasOwn(req.body, 'pip_defaults')) {
            const d = req.body.pip_defaults || {};
            const num = (v, lo, hi, dflt) => {
                const n = Number(v);
                return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : dflt;
            };
            // Fractions of the player box, so the overlay lands in the same relative
            // place regardless of the viewer's window size.
            fields.pip_defaults = JSON.stringify({
                x: num(d.x, 0, 1, 0.72), y: num(d.y, 0, 1, 0.70), w: num(d.w, 0.08, 0.6, 0.25),
            });
        }
        if (hasOwn(req.body, 'sort_order')) {
            fields.sort_order = parseInt(req.body.sort_order) || 0;
        }
        if (hasOwn(req.body, 'slug')) {
            const slug = req.body.slug ? req.body.slug.trim().toLowerCase() : null;
            if (slug) {
                if (!db.isValidManagedStreamSlug(slug)) {
                    return res.status(400).json({ error: 'Invalid slug format' });
                }
                if (await db.isManagedStreamSlugTaken(req.user.id, slug, msId)) {
                    return res.status(409).json({ error: 'Slug already in use' });
                }
            }
            fields.slug = slug;
        }

        // Slot-level settings
        if (hasOwn(req.body, 'streaming_method')) {
            const validMethods = new Set(['browser', 'whip', 'cli', 'rtmp']);
            const method = String(req.body.streaming_method || '').trim().toLowerCase();
            if (!validMethods.has(method)) return res.status(400).json({ error: 'Invalid streaming_method' });
            fields.streaming_method = method;
            // Auto-derive protocol from method
            if (method === 'browser' || method === 'whip') fields.protocol = 'webrtc';
            else if (method === 'cli') fields.protocol = 'jsmpeg';
            else if (method === 'rtmp') fields.protocol = 'rtmp';
        }
        if (hasOwn(req.body, 'browser_mode')) {
            const validModes = new Set(['camera', 'camera_only', 'mic_only', 'screen']);
            const mode = String(req.body.browser_mode || '').trim().toLowerCase();
            if (!validModes.has(mode)) return res.status(400).json({ error: 'Invalid browser_mode' });
            fields.browser_mode = mode;
        }
        // A slot's own visibility, or null / "account": follow the account's default (Dashboard, Recordings).
        const slotVisibility = (value) => {
            if (value == null) return null;
            const vis = String(value).trim().toLowerCase();
            if (vis === '' || vis === 'account') return null;
            return ['unlisted', 'private'].includes(vis) ? vis : 'public';
        };
        if (hasOwn(req.body, 'unlisted')) fields.unlisted = !!cleanBooleanFlag(req.body.unlisted);
        // Who came from where (migration 0111): counts each place once a minute while live; off to begin with.
        if (hasOwn(req.body, 'where_from')) fields.where_from = !!cleanBooleanFlag(req.body.where_from);
        // Moments from all chats (migration 0113): clips when several chats jump at once; off to begin with.
        if (hasOwn(req.body, 'chat_moments')) fields.chat_moments = !!cleanBooleanFlag(req.body.chat_moments);
        // Everybody plays (migration 0116): "Ask everybody" in the live controls; off to begin with.
        if (hasOwn(req.body, 'everybody_plays')) fields.everybody_plays = !!cleanBooleanFlag(req.body.everybody_plays);
        // Captions for OBS and other encoders (migration 0121): the streamer's own words, so only the streamer switches it.
        if (hasOwn(req.body, 'encoder_captions')) {
            if (ms.user_id !== req.user.id) return res.status(403).json({ error: 'Only the streamer can change captions' });
            fields.encoder_captions = !!cleanBooleanFlag(req.body.encoder_captions);
        }
        // An unlisted slot keeps its name, and one with none is named, in the write itself (db.updateManagedStream): a
        // check here would read the slot as it was before a save running beside this one named it.
        if (hasOwn(req.body, 'default_vod_visibility')) fields.default_vod_visibility = slotVisibility(req.body.default_vod_visibility);
        if (hasOwn(req.body, 'default_clip_visibility')) fields.default_clip_visibility = slotVisibility(req.body.default_clip_visibility);
        if (hasOwn(req.body, 'slot_vod_recording_enabled')) {
            fields.slot_vod_recording_enabled = cleanBooleanFlag(req.body.slot_vod_recording_enabled) ? 1 : 0;
        }
        if (hasOwn(req.body, 'slot_clip_recording_enabled')) {
            fields.slot_clip_recording_enabled = cleanBooleanFlag(req.body.slot_clip_recording_enabled) ? 1 : 0;
        }
        if (hasOwn(req.body, 'slot_clip_notify_enabled')) {
            fields.slot_clip_notify_enabled = cleanBooleanFlag(req.body.slot_clip_notify_enabled) ? 1 : 0;
        }
        if (hasOwn(req.body, 'slot_powerchat_relay')) {
            fields.slot_powerchat_relay = cleanBooleanFlag(req.body.slot_powerchat_relay) ? 1 : 0;
        }
        if (hasOwn(req.body, 'slot_powerchat_count_rs_views')) {
            fields.slot_powerchat_count_rs_views = cleanBooleanFlag(req.body.slot_powerchat_count_rs_views) ? 1 : 0;
        }
        if (hasOwn(req.body, 'weather_zip')) {
            fields.weather_zip = req.body.weather_zip ? String(req.body.weather_zip).trim().slice(0, 20) : null;
        }
        if (hasOwn(req.body, 'weather_detail')) {
            const detail = String(req.body.weather_detail || 'basic').trim().toLowerCase();
            fields.weather_detail = ['basic', 'detailed', 'off'].includes(detail) ? detail : 'basic';
        }
        if (hasOwn(req.body, 'weather_show_location')) {
            fields.weather_show_location = cleanBooleanFlag(req.body.weather_show_location) ? 1 : 0;
        }
        if (hasOwn(req.body, 'mic_only_image')) {
            fields.mic_only_image = req.body.mic_only_image ? String(req.body.mic_only_image).trim().slice(0, 500) : null;
        }
        if (hasOwn(req.body, 'bot')) {
            // The robot this slot shows (12-12): 'channel' (the channel's, the default), 'none', or a Bot robot id.
            // Like the channel's binding, only a robot the slot's owner owns or runs on Bot (server/bot/may-bind.js).
            const attach = require('../bot/embed').attachFromBody(req.body.bot);
            if (!attach.ok) return res.status(400).json({ error: "bot must be 'channel', 'none' or a Bot robot id (rob_…)" });
            if (require('../bot/embed').validRobotId(req.body.bot)) {
                const no = await require('../bot/may-bind').refusal(ms.user_id, req.body.bot);
                if (no) return res.status(no.status).json({ error: no.error });
            }
            fields.bot_attach = attach.value;
        }

        if (titleRollout.allows(ms.user_id) && fields.title !== undefined) {
            if (!await manualTitles.slot({ slot: ms, fields })) return res.status(404).json({ error: 'Managed stream not found' });
        } else {
            await db.updateManagedStream(msId, ms.user_id, fields);
            // Legacy title history remains best-effort when v2 is off.
            if (hasOwn(req.body, 'title') && fields.title && fields.title !== ms.title) {
                try {
                    const live = await db.get('SELECT id FROM streams WHERE managed_stream_id = ? AND is_live = 1 ORDER BY id DESC LIMIT 1', [msId]);
                    await require('./auto-title').record({ userId: ms.user_id, msId, streamId: live ? live.id : null, title: fields.title, source: 'streamer' });
                } catch { /* the history is not the save */ }
            }
        }
        // A relayed !word on this slot's streams plays the robot it shows now, not the one cached before the save.
        if (hasOwn(fields, 'bot_attach')) chatRelayService.forgetStageRobots({ managedStreamId: msId });
        if (fields.encoder_captions === false) await require('../ai/encoder-captions').switchedOff(msId);
        // The one PIP an older page sets (pip_source_msid, pip_defaults) becomes the slot's whole PIP list (stream_pips).
        if (hasOwn(req.body, 'pip_source_msid')) {
            let d = {};
            try { d = fields.pip_defaults ? JSON.parse(fields.pip_defaults) : {}; } catch { d = {}; }
            await db.setPipsForManagedStream(msId, fields.pip_source_msid ? [{ source_msid: fields.pip_source_msid, ...d }] : []);
            try { void require('./live-events').emitPipsChanged(msId); } catch { /* the poll still settles it */ }
        }
        const updated = await db.getManagedStreamById(msId);
        if (fields.content_labels) await db.setLiveStreamsContentLabels(msId, contentLabels.labelsOf(updated).labels);
        if (fields.unlisted !== undefined && fields.unlisted !== !!ms.unlisted) await require('./unlisted').changed(updated).catch((err) => console.warn('[Unlisted] after the save:', err.message));

        // A new title goes to Twitch, YouTube and Kick where the slot switched it on, each on its own (server/profiles-elsewhere):
        // the owner's own edit only (by), never staff's, whom the page editor does not let change it there either.
        // One title everywhere (server/openre/one-title.js) takes the category with it, as the streamer picked it.
        const picked = hasOwn(req.body, 'category') ? fields.category : undefined;
        if (hasOwn(req.body, 'title') && fields.title) {
            require('../profiles-elsewhere').keepTitle(updated, fields.title, { by: req.user.id, category: picked }).catch((err) => console.warn('[PagesElsewhere] title:', err.message));
        } else if (picked) {
            require('../openre/one-title').send(updated, { category: picked }, { by: req.user.id }).catch((err) => console.warn('[OneTitle]', err.message));
        }

        res.json({ managed_stream: updated });
    } catch (err) {
        console.error('[ManagedStreams] Update error:', err.message);
        res.status(500).json({ error: 'Failed to update managed stream' });
    }
});

// ── Picture-in-picture (stream_pips, migration 0021) ─────────
// Up to db.MAX_PIPS streams over a slot's stream: the streamer's own slots or anyone's (owner, 2026-10-26: "it should be
// able to use other streams (maybe not even just that streamer, like any streams on the site)"), each starting where
// the streamer put it; every viewer moves and resizes them for themselves (public/js/stream-pip.js).
//   GET /managed/:id/pips                 → { pips, max }
//   PUT /managed/:id/pips { pips: [{ source_msid, x, y, w, muted }] } → { pips, max }: replaces them, in that order
//   GET /pip-sources?username=            → { username, slots }: a person's slots to pick from (your own without one)
async function pipSlotFor(req, res) {
    const msId = parseInt(req.params.id, 10);
    const ms = Number.isFinite(msId) ? await db.getManagedStreamById(msId) : null;
    if (!ms) { res.status(404).json({ error: 'Managed stream not found' }); return null; }
    if (ms.user_id !== req.user.id && !await staffMayModerate(req.user, ms.user_id)) { res.status(403).json({ error: 'Not your managed stream' }); return null; }
    return ms;
}
router.get('/managed/:id/pips', requireAuth, async (req, res) => {
    const ms = await pipSlotFor(req, res);
    if (!ms) return;
    res.json({ pips: await db.getPipsForManagedStream(ms.id, { own: true }), max: db.MAX_PIPS });
});
router.put('/managed/:id/pips', requireAuth, async (req, res) => {
    try {
        const ms = await pipSlotFor(req, res);
        if (!ms) return;
        const list = req.body && req.body.pips;
        if (!Array.isArray(list)) return res.status(400).json({ error: 'pips must be a list' });
        if (list.length > db.MAX_PIPS) return res.status(400).json({ error: `At most ${db.MAX_PIPS} picture-in-picture streams` });
        const seen = new Set();
        for (const p of list) {
            const src = parseInt(p && p.source_msid, 10);
            if (!Number.isFinite(src)) return res.status(400).json({ error: 'Each picture-in-picture needs a stream slot' });
            if (src === ms.id) return res.status(400).json({ error: 'A slot cannot show itself as a picture-in-picture' });
            if (seen.has(src)) return res.status(400).json({ error: 'That stream is already a picture-in-picture here' });
            seen.add(src);
            const slot = await db.getManagedStreamById(src);
            if (!slot) return res.status(404).json({ error: 'That stream slot does not exist' });
            const owner = slot.user_id === ms.user_id ? null : await db.getUserById(slot.user_id);
            if (owner && owner.is_banned) return res.status(404).json({ error: 'That stream slot does not exist' });
            // Another account's unlisted slot (migration 0078): its number counts up, so it is as if there were none.
            if (owner && slot.unlisted) return res.status(404).json({ error: 'That stream slot does not exist' });
            // So is another account's private or unlisted agent stream: its title and its stream are its own page's.
            if (owner && await db.isSlotHidden(slot.id)) return res.status(404).json({ error: 'That stream slot does not exist' });
            if (Number(slot.is_nsfw) && !Number(ms.is_nsfw)) return res.status(400).json({ error: 'An 18+ stream can only be shown over another 18+ stream' });
            p.source_msid = src;
        }
        await db.setPipsForManagedStream(ms.id, list);
        // Open viewers of this slot re-read their picture-in-picture list now (M7-PIP), not on the next poll.
        try { void require('./live-events').emitPipsChanged(ms.id); } catch { /* the poll still settles it */ }
        res.json({ pips: await db.getPipsForManagedStream(ms.id, { own: true }), max: db.MAX_PIPS });
    } catch (err) {
        console.error('[PiP] Save error:', err.message);
        res.status(500).json({ error: 'Failed to save the picture-in-picture streams' });
    }
});
router.get('/pip-sources', requireAuth, async (req, res) => {
    const name = String(req.query.username || '').trim().replace(/^@/, '').slice(0, 64);
    const user = name ? await db.getUserByUsername(name) : req.user;
    if (!user || user.is_banned) return res.status(404).json({ error: 'No such streamer' });
    // Somebody else's slots leave the unlisted ones out: the picker would tell their names (migration 0078).
    res.json({ username: user.username, slots: await db.getPipSourceSlots(user.id, { own: Number(user.id) === Number(req.user.id) }) });
});

// Delete a managed stream
router.delete('/managed/:id', requireAuth, async (req, res) => {
    try {
        const msId = parseInt(req.params.id);
        const ms = await db.getManagedStreamById(msId);
        if (!ms) return res.status(404).json({ error: 'Managed stream not found' });
        if (ms.user_id !== req.user.id && !await staffMayModerate(req.user, ms.user_id)) {
            return res.status(403).json({ error: 'Not your managed stream' });
        }

        // Prevent deleting a managed stream that has an active live session
        const liveSessions = await db.getLiveStreamsByUserId(ms.user_id) || [];
        const isLive = liveSessions.some(s => s.managed_stream_id === msId);
        if (isLive) {
            return res.status(409).json({ error: 'Cannot delete a managed stream that is currently live. End the stream first.' });
        }

        await db.deleteManagedStream(msId, ms.user_id);
        res.json({ message: 'Managed stream deleted' });
    } catch (err) {
        console.error('[ManagedStreams] Delete error:', err.message);
        res.status(500).json({ error: 'Failed to delete managed stream' });
    }
});

// Regenerate stream key for a managed stream
router.post('/managed/:id/regenerate-key', requireAuth, async (req, res) => {
    try {
        const msId = parseInt(req.params.id);
        const ms = await db.getManagedStreamById(msId);
        if (!ms) return res.status(404).json({ error: 'Managed stream not found' });
        if (ms.user_id !== req.user.id) {
            return res.status(403).json({ error: 'Not your managed stream' });
        }

        const crypto = require('crypto');
        // OpenRestream ingests this slot: OpenRestream rotates its key (the old one stops working at once) and
        // the new one is shown here, once.
        if (openreAuthority.authorityOf(ms) === 'openre') {
            // Live's own key for the slot is replaced too, first and never shown: Live refuses it only while the slot is
            // on OpenRestream, a move back makes it usable again, and only a written key takes the slot off the owner's
            // list of keys that may still be the ones exposed until 2026-09-17 (server/admin/stream-key-exposure.js).
            await db.run('UPDATE managed_streams SET stream_key = ?, updated_at = ov_now() WHERE id = ?', [crypto.randomBytes(20).toString('hex'), msId]);
            require('./rtmp-door').soon((door) => door.renewed({ slotId: msId }));
            try {
                const subject = await require('../auth/identity-sync').subjectOf(ms.user_id);
                return res.json(await openreAuthority.rotateFor(ms, subject));
            } catch (err) {
                return res.status(502).json({ error: `Could not rotate the key on OpenRe.Stream: ${err.message}` });
            }
        }

        const newKey = crypto.randomBytes(20).toString('hex');
        await db.run('UPDATE managed_streams SET stream_key = ?, updated_at = ov_now() WHERE id = ?', [newKey, msId]);
        // An OBS on the old key through OpenRestream's door is closed there, and the old key's door names are gone.
        require('./rtmp-door').soon((door) => door.renewed({ slotId: msId }));
        res.json({ stream_key: newKey });
    } catch (err) {
        console.error('[ManagedStreams] Regenerate key error:', err.message);
        res.status(500).json({ error: 'Failed to regenerate key' });
    }
});

// ── Recording of a slot that goes live through OpenRestream ───────────────
// OpenRestream records such a stream by its own setting (its definition's recording_mode), not by Live's slot
// switches: the Go Live page shows what OpenRestream will really do, and this is its one press that turns recording
// on, carried to OpenRestream as the slot's owner. Live never records a mirrored stream against that setting.
router.post('/managed/:id/openre-recording', requireAuth, async (req, res) => {
    try {
        const msId = parseInt(req.params.id, 10);
        const ms = Number.isFinite(msId) ? await db.getManagedStreamById(msId) : null;
        if (!ms) return res.status(404).json({ error: 'Managed stream not found' });
        if (ms.user_id !== req.user.id) return res.status(403).json({ error: 'Not your managed stream' });
        if (openreAuthority.authorityOf(ms) !== 'openre') {
            return res.status(409).json({ error: 'This slot goes live on OpenVibe Live: its recording is set on this page' });
        }
        const subject = await require('../auth/identity-sync').subjectOf(ms.user_id);
        if (!subject) return res.status(409).json({ error: 'No confirmed OpenVibe identity for this slot' });
        const out = await openreAuthority.setRecordingMode(ms, 'vod', { subject });
        console.log(`[OpenRe.Stream] ${req.user.username} asked to turn recording on for slot ${ms.id} (stream ${out.openre_stream_id})`);
        return res.json(out);
    } catch (err) {
        console.error('[OpenRe.Stream] recording change failed:', err.message);
        return res.status(err.status && err.status < 500 ? err.status : 502).json({ error: `Could not change the recording on OpenRe.Stream: ${err.message}` });
    }
});

// ── What happened during a stream (stream-history.js) ───────
// Its recording parts (each its own VOD, with where it starts in stream time), the broadcaster's picture sizes and
// reconnects, in seconds since the stream started. The player rewinds across parts with it; a part whose VOD the
// viewer cannot see is listed without its VOD.
// A live stream's PIPs now (attachPips), for a player already showing it: it asks again every 30 s, so a PIP whose
// stream goes live later appears, and one that ends goes.
// unlistedStreamClosed and STREAM_GATE_SQL: stream-gate.js (the Vibes leaderboard of a stream asks the same).
/**
 * The gate of every read of a stream by its number (GET /:id, /:id/pips, /:id/health, /:id/history): unlistedStreamClosed
 * above (a named unlisted slot's; a private or unlisted agent stream's, its streamer's and staff's only). → true when
 * the answer is already sent: 404. `stream` needs STREAM_GATE_SQL's columns (db.getStreamById has them).
 */
function streamRefused(req, res, stream) {
    const closed = !stream || unlistedStreamClosed(req, stream);
    if (closed) res.set('Cache-Control', 'no-store').status(404).json({ error: 'Stream not found' });
    return closed;
}
router.get('/:id/pips', optionalAuth, async (req, res) => {
    const id = parseInt(req.params.id, 10);
    const stream = Number.isFinite(id) ? await db.get(STREAM_GATE_SQL, [id]).then((r) => r || null, () => undefined) : null;   // null = no such stream, undefined = the read failed
    if (stream === undefined) return res.set('Cache-Control', 'no-store').status(503).json({ error: 'Try again' });
    if (streamRefused(req, res, stream)) return;
    // An unlisted stream's answer is for this reader only: a shared cache must not hand it to a read without the name.
    // So is an agent stream's, public or not: it may be made private in the next second. The player's push-triggered
    // re-reads revalidate (stream-pip.js poll(fresh)), so 15 s never delays a change (M7-PIP).
    // The streamer's (and staff's) answer holds their own unlisted PIPs with their names: theirs only too.
    const own = ownsStream(req, stream.user_id);
    res.set('Cache-Control', own || stream.unlisted || stream.agent_hidden || stream.kept_unlisted || stream.managed_stream_kind === 'agent'
        ? 'private, max-age=15' : 'public, max-age=15');
    res.json({ pips: (await attachPips({ managed_stream_id: stream.is_live ? stream.managed_stream_id : null }, { own })).pip_overlays });
});

// How a live stream reaches OpenVibe and whether its sound does (12-11; the owner: "see like what streaming method people
// are using … debug shit"; AlaBen's stream was silent and nobody could tell). The player's Stream stats read it. Public:
// the way in, which tracks the server receives, and the sound state; never a key, an address or a session id.
router.get('/:id/health', optionalAuth, async (req, res) => {
    const id = parseInt(req.params.id, 10);
    const stream = Number.isFinite(id) ? await db.get(STREAM_GATE_SQL, [id]).then((r) => r || null, () => undefined) : null;   // null = no such stream, undefined = the read failed
    if (stream === undefined) return res.set('Cache-Control', 'no-store').status(503).json({ error: 'Try again' });
    if (streamRefused(req, res, stream)) return;
    let ingest = stream.protocol || 'unknown';
    let tracks = null;
    if (stream.is_live && ['webrtc', 'browser', 'screen'].includes(stream.protocol)) {
        try {
            if (await openreMirror.hasLiveSession(stream.id)) ingest = 'openrestream';
            else if (require('./whip-handler').hasActiveSessionsForStream(stream.id)) ingest = 'whip';
            else ingest = 'browser';
            const h = await webrtcSFU.ingestHealth(`stream-${stream.id}`);
            tracks = { video: !!h.video.present, audio: !!h.audio.present, video_score: h.video.score, audio_score: h.audio.score };
        } catch { /* the way in stays the protocol */ }
    }
    res.set('Cache-Control', 'no-store');
    res.json({ id: stream.id, live: !!stream.is_live, ingest, tracks, audio: require('./audio-health').stateOf(stream.id) });
});

// Stream health in plain words (Task AC): the studio posts its own session facts (same device/
// orientation/source/network/reconnect facts Task AA detects) and reads the summary after a
// stream. Owner-only: nothing is tracked for anyone but the streamer in their own session.
const HEALTH_EVENT_FIELDS = new Set(['kind', 'device', 'from_device', 'orientation', 'from_source', 'to_source', 'network', 'from_network', 'gap_s', 'timestamp']);
router.post('/:id/health-event', requireAuth, async (req, res) => {
    try {
        const stream = await db.getStreamById(req.params.id);
        if (!stream) return res.status(404).json({ error: 'Stream not found' });
        if (stream.user_id !== req.user.id) return res.status(403).json({ error: 'Not your stream' });
        const body = req.body || {};
        if (Object.keys(body).some((k) => !HEALTH_EVENT_FIELDS.has(k))) return res.status(400).json({ error: 'Invalid health event' });
        const event = streamHealth.normalizeEvent(body);
        if (!event) return res.status(400).json({ error: 'Invalid health event' });
        await require('./stream-history').healthEvent(stream.id, event);
        res.json({ ok: true });
    } catch (err) {
        console.error('[Streaming]', err.message);
        res.status(500).json({ error: 'Could not record health event' });
    }
});

router.get('/:id/health-summary', requireAuth, async (req, res) => {
    try {
        const stream = await db.getStreamById(req.params.id);
        if (!stream) return res.status(404).json({ error: 'Stream not found' });
        if (stream.user_id !== req.user.id) return res.status(403).json({ error: 'Not your stream' });
        const history = require('./stream-history');
        const [h, events] = await Promise.all([history.forStream(stream.id), history.healthForStream(stream.id)]);
        res.set('Cache-Control', 'private, no-store');
        res.json({ ok: true, live: !!stream.is_live, ...streamHealth.summarize(stream, { reconnects: h.reconnects, shapes: h.shapes, events, parts: h.parts }) });
    } catch (err) {
        console.error('[Streaming]', err.message);
        res.status(500).json({ error: 'Could not load stream health' });
    }
});

// ── DVR hover pictures ─────────────────────────────────────────
// The seek bar's hover stills come from the stream's own thumbnails, not
// Media's timeline (server/streaming/live-dvr-frames.js): the index at
// GET /:id/dvr-frames/:vod names one recording part's sheets and recent
// tiles, and GET /:id/dvr-frames/:vod/:file serves one picture. The part's
// VOD is in both: every part starts again at sheet-0.jpg, so a cached picture
// of an earlier part can never answer for the next one, and a URL of a part
// that is no longer the active one answers 404. Same-origin, so the bar
// fetches them with its own credentials; only a public recording on a listed
// slot is cached shared (live-dvr-frames.js checkAccess).
function dvrFramesDenied(res, status) {
    return res.set('Cache-Control', 'no-store').status(status).json({ error: status === 503 ? 'Try again' : 'Not found' });
}

router.get('/:id/dvr-frames/:vod', optionalAuth, async (req, res) => {
    try {
        const frames = require('./live-dvr-frames');
        const checked = await frames.checkAccess(req, req.params.id);
        if (checked.denied) return dvrFramesDenied(res, checked.denied);
        if (String(req.params.vod) !== String(checked.rec.vodId)) return dvrFramesDenied(res, 404);
        const body = frames.indexFor(checked.stream.id, checked.rec.vodId)
            || { frames: { status: 'pending', max_distance_ms: frames.config.maxDistanceMs, sheets: [], recent: [] }, ranges: [], gaps: [] };
        res.set('Cache-Control', checked.indexCache);
        res.json(body);
    } catch (err) {
        console.error('[Streams] dvr-frames error:', err.message);
        dvrFramesDenied(res, 503);
    }
});

router.get('/:id/dvr-frames/:vod/:file', optionalAuth, async (req, res) => {
    try {
        const frames = require('./live-dvr-frames');
        const checked = await frames.checkAccess(req, req.params.id);
        if (checked.denied) return dvrFramesDenied(res, checked.denied);
        if (String(req.params.vod) !== String(checked.rec.vodId)) return dvrFramesDenied(res, 404);
        const abs = frames.framePath(checked.stream.id, checked.rec.vodId, req.params.file);
        if (!abs) return dvrFramesDenied(res, 404);
        const { pipeline } = require('stream');
        const fs = require('fs');
        res.writeHead(200, {
            'Content-Type': 'image/jpeg',
            'Content-Length': fs.statSync(abs).size,
            // Shared for a minute only for a public recording on a listed slot
            // (a recording made private stops being served within it); every
            // other read is never stored.
            'Cache-Control': checked.cache,
        });
        return pipeline(fs.createReadStream(abs), res, () => {});
    } catch (err) {
        console.error('[Streams] dvr-frames file error:', err.message);
        if (!res.headersSent) dvrFramesDenied(res, 503);
    }
});

router.get('/:id/history', optionalAuth, async (req, res) => {
    try {
        const stream = await db.getStreamById(req.params.id);
        if (streamRefused(req, res, stream)) return;
        const history = require('./stream-history');
        const media = require('../media-client');
        const access = require('../media-proxy/access');
        const lookups = require('../media-proxy/lookups');
        const canSeeHidden = !!(req.user && (Number(req.user.id) === Number(stream.user_id) || can(req.user, 'staff.content.view_private')));
        const h = await history.forStream(stream.id);
        let active = null;
        try { active = require('./recorder').getActiveRecording(stream.id)?.vodId || null; } catch { /* */ }
        const parts = await Promise.all(h.parts.map(async (p) => {
            let vod = null;
            try { vod = p.vod_id ? await media.getVod(p.vod_id) : null; } catch { /* Media unreachable: listed without it */ }
            // History is a listing: an individual view grant does not make a part public.
            const seen = vod && (canSeeHidden || lookups.isPublic(vod)) && await access.canView(req.user, vod).catch(() => false);
            const recording = !!(active && p.vod_id === active && stream.is_live);
            // A finished part plays from Media's timeline playlist when it has one (one period per shape), else its file.
            if (seen) media.setPlaybackUrls(vod, 'vod');
            const src = seen && !recording ? (vod.hls_url || vod.file_url || null) : null;
            return { part: p.part, vod_id: seen ? p.vod_id : null, at: p.at, end: p.end, recording, src, hls: !!(src && /\.m3u8(\?|$)/.test(src)) };
        }));
        res.set('Cache-Control', 'private, max-age=0');
        res.json({
            stream_id: stream.id,
            started_at: stream.started_at || null,
            is_live: !!stream.is_live,
            now_sec: stream.is_live ? history.streamSeconds(stream) : null,
            parts,
            shapes: h.shapes.map(({ at, width, height }) => ({ at, width, height })),
            reconnects: h.reconnects,
        });
    } catch (err) {
        console.error('[Streams] history error:', err.message);
        res.status(500).json({ error: 'Failed to get the stream history' });
    }
});

// ── Get Stream Details ───────────────────────────────────────
// UTC discovery looks up the durable stream, not an active in-process recording. Old DVR/seek stays unchanged.
router.get('/:id/timeline', utcTimeline.gate, optionalAuth, utcTimeline.makeHandler());

router.get('/:id', optionalAuth, async (req, res) => {
    try {
        const stream = await db.getStreamById(req.params.id);
        if (streamRefused(req, res, stream)) return;
        const agentSession = stream.managed_stream_kind === 'agent';
        delete stream.managed_stream_kind;

        // Read the key before redacting it: the JSMPEG relay channel is addressed by the slot key,
        // and deleting it first sent slot-keyed JSMPEG streams to the account-key channel.
        const jsmpegKey = stream.managed_stream_key || (await db.getUserById(stream.user_id))?.stream_key;
        delete stream.stream_key;
        delete stream.managed_stream_key;

        if (stream.is_live) {
            const endpoint = await streamOffers.endpointFor(stream, { key: jsmpegKey, jsmpegRelay, webrtcEndpoint, jsmpegPublicUrl: config.jsmpeg.publicUrl });
            if (endpoint !== undefined) stream.endpoint = endpoint;
            await require('./jsmpeg-view-ticket').attach(stream, req, res);
            await attachPlaybackOffers([stream], { baseUrl: config.baseUrl });
            if (stream.playback) res.set('Cache-Control', 'private, no-store');
            await require('../ai/encoder-captions').markShown([stream]);
        }

        stream.cameras = await db.all('SELECT * FROM cameras WHERE stream_id = ?', [stream.id]);
        // Always empty: Live's robot controls are gone (OpenVibe.Bot's now). Kept one release for N-1 tabs that read it;
        // it goes with the controls tables' contract migration.
        stream.controls = [];
        stream.channel = publicChannel(await db.getChannelByUserId(stream.user_id)) || null;
        if (utcTimeline.enabled() && (!req.get('authorization') || req.user) &&
            await utcTimeline.canDiscover(req.user, Number(stream.id)).catch(() => false)) {
            stream.timeline_url = `/api/streams/${stream.id}/timeline`;
        }

        // Picture-in-picture camera overlay: another SLOT of this owner's whose live
        // stream should be drawn on top of this one. It is a normal stream in its own
        // right (own VOD, clips, transcript, restreams) — the player only needs to know
        // which live stream to put in the overlay and where to start it. Null whenever
        // nothing is configured or the camera slot is not currently live, so the player
        // simply renders no overlay.
        const ownPips = ownsStream(req, stream.user_id);
        await attachPips(stream, { own: ownPips });
        // The streamer's answer may hold their own unlisted PIPs' names: no shared cache keeps it.
        if (ownPips && !/private/.test(res.get('Cache-Control') || '')) res.set('Cache-Control', 'private, no-cache');

        // One count everywhere (viewer-totals.js): live streams carry native, external, ai and their sum,
        // plus the places list so the watch page and taps agree.
        if (stream.is_live) {
            try {
                const vt = require('./viewer-totals');
                const c = await vt.liveCounts(stream);
                const native = Math.max(Number(stream.viewer_count) || 0, Number(c.sockets) || 0);
                const external = Number(c.ext && c.ext.total) || 0;
                const ai = Math.max(0, Number(c.ai) || 0);
                stream.ai_viewer_count = ai;
                stream.ai_counted = c.aiCounted !== false;
                stream.viewer_places = viewerPlaces({ native, platforms: (c.ext && c.ext.breakdown) || [], ai, countAi: stream.ai_counted });
                stream.total_viewer_count = stream.viewer_places.total;
                stream.viewer_count = native;
                stream.external_viewer_count = external;
                stream.viewer_counts = { native, external, ai, total: stream.total_viewer_count };
            } catch { /* stored counts */ }
        }

        const networkFollows = require('../social/network-follows');
        if (req.user) stream.isFollowing = await networkFollows.isFollowing(req.user.id, stream.user_id);
        stream.follower_count = await networkFollows.followerCount(stream.user_id);

        // The one view store's numbers (views, engaged viewers, peak concurrent) for the stream page.
        try { stream.counts = (await require('../media-client').viewCounts([{ service: 'live', kind: 'stream', id: String(stream.id) }]))[`live:stream:${stream.id}`] || null; } catch { stream.counts = null; }

        // The owner's fresh studio session needs the last device to emit a switch card on another device.
        if (req.user && Number(req.user.id) === Number(stream.user_id)) await attachBroadcastDevice(stream);
        // An unlisted or non-public agent stream's picture goes to its streamer and staff only (db.picturePublic, the
        // rule /api/thumbnails keeps): to anyone else the answer leaves thumbnail_url out, and it is never cached. Read
        // after every wait above; a lookup that fails leaves it out too. Only the agent session's second look follows.
        let gate = null;
        try { gate = await db.getStreamPictureGate(stream.id); } catch { gate = null; }
        if (!db.picturePublic(gate)) {
            res.set('Cache-Control', 'private, no-store');
            if (!(req.user && (Number(req.user.id) === Number(stream.user_id) || require('../auth/permissions').isStaff(req.user)))) delete stream.thumbnail_url;
        }
        // An agent session is checked again before it leaves: it may have been made private while this was read. No shared
        // cache holds even a public one's answer, for the same reason.
        if (agentSession) {
            if (!/no-store/.test(res.get('Cache-Control') || '')) res.set('Cache-Control', 'private, no-cache');
            let now;
            try { now = await db.get(STREAM_GATE_SQL, [stream.id]); } catch (err) {
                console.warn('[Streams] could not read stream ' + stream.id + ' again: ' + err.message);
                return res.set('Cache-Control', 'no-store').status(503).json({ error: 'Try again' });
            }
            if (streamRefused(req, res, now)) return;
        }
        res.json({ stream });
    } catch (err) {
        console.error('[Streams] Get error:', err.message);
        res.status(500).json({ error: 'Failed to get stream' });
    }
});

// ── Start a New Stream (Go Live) ─────────────────────────────
// One go-live per stream slot at a time. A second request while the first is still being created, or within 15 s of it
// while that stream is live (a double tap, a retried request), answers with the same stream instead of opening a second
// one. Two live streams for one slot split the room: on 2026-10-17 viewers' chat and TTS went to one stream while the
// phone studio sat in the other.
const GO_LIVE_REPEAT_MS = 15_000;
const _goLiveInFlight = new Map();   // managed stream id → Promise<{ status, body }>
async function goLiveEndpoint(stream, managedStream) {
    if (stream.protocol === 'jsmpeg') return jsmpegRelay.createChannel(managedStream.stream_key);
    if (stream.protocol === 'webrtc') return { roomId: `stream-${stream.id}` };
    return {};
}
router.post('/', requireAuth, async (req, res) => {
    try {
        const managedStreamId = req.body.managed_stream_id ? parseInt(req.body.managed_stream_id) : null;

        // Look up managed stream — no auto-creation
        let managedStream = null;
        if (managedStreamId) {
            managedStream = await db.getManagedStreamById(managedStreamId);
            if (!managedStream) return res.status(404).json({ error: 'Managed stream not found' });
            if (managedStream.user_id !== req.user.id) {
                return res.status(403).json({ error: 'Not your managed stream' });
            }
        } else {
            // Auto-select first managed stream (but never auto-create)
            const existing = await db.getManagedStreamsByUserId(req.user.id);
            if (existing.length > 0) {
                managedStream = existing[0];
            } else {
                return res.status(400).json({ error: 'Create a stream slot first' });
            }
        }

        const title = cleanText(req.body.title, { maxLength: MAX_TITLE_LENGTH });
        const description = cleanText(req.body.description, { maxLength: MAX_DESCRIPTION_LENGTH, allowEmpty: true });
        const category = cleanText(req.body.category, { maxLength: MAX_CATEGORY_LENGTH });
        const protocol = cleanProtocol(req.body.protocol);
        const tags = cleanTags(req.body.tags);
        const callMode = cleanCallMode(req.body.call_mode);
        const placeName = cleanText(req.body.place_name, { maxLength: 120 });
        const placeUrl = typeof req.body.place_url === 'string' ? req.body.place_url.trim() : '';
        const placeLinkValid = !placeName && !placeUrl || Boolean(placeName && /^https:\/\/openvibe\.tours\/place\/[a-z0-9-]+-plc_[0-9A-HJKMNP-TV-Z]{26}$/.test(placeUrl));

        if ((hasOwn(req.body, 'title') && title === null)
            || (hasOwn(req.body, 'description') && description === null)
            || (hasOwn(req.body, 'category') && category === null)
            || (hasOwn(req.body, 'protocol') && protocol === null)
            || (hasOwn(req.body, 'tags') && tags === null)
            || (hasOwn(req.body, 'call_mode') && callMode === null)
            || !placeLinkValid) {
            return res.status(400).json({ error: 'Invalid stream settings' });
        }

        // The same slot is going live right now: wait for that request and answer with its stream.
        if (_goLiveInFlight.has(managedStream.id)) {
            const first = await _goLiveInFlight.get(managedStream.id);
            return res.status(first.status === 201 ? 200 : first.status).json({ ...first.body, reused: true });
        }
        // It went live moments ago and is still live: the same go-live, asked twice.
        const recent = await db.get('SELECT * FROM streams WHERE managed_stream_id = ? AND is_live = 1 ORDER BY id DESC LIMIT 1', [managedStream.id]);
        const recentAt = recent && recent.started_at ? Date.parse(String(recent.started_at).replace(' ', 'T') + (/[zZ]|[+-]\d\d:?\d\d$/.test(String(recent.started_at)) ? '' : 'Z')) : NaN;
        if (recent && recent.user_id === req.user.id && Date.now() - recentAt < GO_LIVE_REPEAT_MS) {
            const stream = await attachBroadcastDevice(await db.getStreamById(recent.id));
            return res.status(200).json({ stream, endpoint: await goLiveEndpoint(stream, managedStream), reused: true });
        }
        const creating = createGoLive(req, managedStream, { title, description, category, protocol, tags, callMode, placeName, placeUrl });
        _goLiveInFlight.set(managedStream.id, creating);
        try {
            const done = await creating;
            res.status(done.status).json(done.body);
        } finally {
            _goLiveInFlight.delete(managedStream.id);
        }
    } catch (err) {
        console.error('[Streams] Create error:', err.message);
        if (err.status === 503) return res.status(503).json({ error: err.message });
        res.status(500).json({ error: 'Failed to create stream' });
    }
});

/** Create the stream row and start its integrations (POST /api/streams). → { status, body } */
async function createGoLive(req, managedStream, { title, description, category, protocol, tags, callMode, placeName, placeUrl }) {
    const channel = await db.ensureChannel(req.user.id);

    // Streamer role promotion deferred — applied on first real feed ingest
    // (see whip-handler.js, webrtc-sfu producer, jsmpeg relay, rtmp handler)

    // Use managed stream's settings as defaults, allow per-session overrides
    const streamProtocol = protocol || cleanProtocol(managedStream.protocol) || cleanProtocol(channel.protocol) || 'webrtc';
    const awaitOpenrePublication = openreAuthority.authorityOf(managedStream) === 'openre';
    // The slot's or channel's pick carries over; an untouched one (Auto, Other, the old 'irl' default) does not,
    // so the AI's read can show (server/streaming/category.js). null → the AI classifies the stream from what it shows.
    const { pickedCategory } = require('./category');
    const streamCategory = category || cleanText(pickedCategory(managedStream), { maxLength: MAX_CATEGORY_LENGTH }) || cleanText(pickedCategory(channel), { maxLength: MAX_CATEGORY_LENGTH }) || null;

    // The relay's ports first: with none free there must be no live stream that nothing can be sent to.
    if (streamProtocol === 'jsmpeg') await jsmpegRelay.createChannel(managedStream.stream_key);

    const result = await db.createStream({
        user_id: req.user.id,
        channel_id: channel.id,
        managed_stream_id: managedStream.id,
        title: title || cleanText(managedStream.title, { maxLength: MAX_TITLE_LENGTH }) || `${req.user.display_name}'s Stream`,
        description: description ?? cleanText(managedStream.description, { maxLength: MAX_DESCRIPTION_LENGTH, allowEmpty: true }) ?? '',
        category: streamCategory,
        protocol: streamProtocol,
        awaitOpenrePublication,
        is_nsfw: channel.force_nsfw ? 1 : (hasOwn(req.body, 'is_nsfw') ? cleanBooleanFlag(req.body.is_nsfw) : !!channel.is_nsfw),
        place_name: placeName || null,
        place_url: placeUrl || null,
    });

    const streamId = result.lastInsertRowid;

    // Initialize heartbeat
    await db.run('UPDATE streams SET last_heartbeat = ov_now() WHERE id = ?', [streamId]);

    if (tags && tags.length > 0) {
        await db.run('UPDATE streams SET tags = ? WHERE id = ?', [JSON.stringify(tags), streamId]);
    }

    // Set call mode if provided — create a stream voice channel
    if (callMode) {
        await db.run('UPDATE streams SET call_mode = ? WHERE id = ?', [callMode, streamId]);
        await callsAuthority.createStreamChannel(streamId, callMode, req.user.id);
    }

    const endpoint = await goLiveEndpoint({ id: streamId, protocol: streamProtocol }, managedStream);

    await db.run(
        `INSERT INTO cameras (stream_id, camera_index, label, protocol) VALUES (?, 0, 'Main', ?)`,
        [streamId, streamProtocol]
    );

    const stream = await attachBroadcastDevice(await db.getStreamById(streamId));
    // Going live: the title and category the streamer gave, to Twitch and Kick when One title is on (only what is new).
    require('../openre/one-title').send(managedStream, { title: title || managedStream.title, category: streamCategory }, { by: req.user.id, again: true })
        .catch((err) => console.warn('[OneTitle]', err.message));
    chatRelayService.startForStream(stream).catch((relayErr) => {
        console.warn(`[ChatRelay] Failed to start relay for stream ${streamId}:`, relayErr.message);
    });
    try { require('../integrations/ai-chatbot-service').startForStream(stream); } catch (aiErr) { console.warn('[AI-Bots] start failed:', aiErr.message); }

    // A row reserved for OpenRestream is not a publication. Its authenticated
    // start event supplies the actual clock before announcing this slot.
    // A camera PIP is a stream of its own, but not a second go-live: when this slot is listed as a PIP of
    // another live stream, the host already announced the channel. Create and record the camera stream,
    // but do not send another cross-site go-live toast or chat link.
    if (!awaitOpenrePublication) {
        const liveEvents = require('./live-events');
        if (await require('./announce-gate').shouldAnnounceGoLive(stream, req.user)) {
            try { liveEvents.announceGoLive(stream, req.user); } catch { /* */ }
        }
    }

    return { status: 201, body: { stream, endpoint } };
}

// ── Update Stream Info ───────────────────────────────────────
router.put('/:id', requireAuth, async (req, res) => {
    try {
        const stream = await db.getStreamById(req.params.id);
        if (!stream) return res.status(404).json({ error: 'Stream not found' });
        if (stream.user_id !== req.user.id && !await staffMayModerate(req.user, stream.user_id)) {
            return res.status(403).json({ error: 'Not your stream' });
        }

        const title = cleanText(req.body.title, { maxLength: MAX_TITLE_LENGTH });
        const description = cleanText(req.body.description, { maxLength: MAX_DESCRIPTION_LENGTH, allowEmpty: true });
        const category = cleanText(req.body.category, { maxLength: MAX_CATEGORY_LENGTH });
        const tags = cleanTags(req.body.tags);
        // The creator confirms or clears labels on the live session too (L1): this applies them and drops the
        // confirmed ones from the AI's suggestions. A label never hides the stream from its own creator.
        const labels = hasOwn(req.body, 'labels') ? contentLabels.parseLabels(req.body.labels) : undefined;

        if ((hasOwn(req.body, 'title') && title === null)
            || (hasOwn(req.body, 'description') && description === null)
            || (hasOwn(req.body, 'category') && category === null)
            || (hasOwn(req.body, 'tags') && tags === null)
            || labels === null) {
            return res.status(400).json({ error: 'Invalid stream update' });
        }

        const updates = [];
        const params = [];

        if (title !== undefined) { updates.push('title = ?'); params.push(title); }
        if (description !== undefined) { updates.push('description = ?'); params.push(description); }
        if (category !== undefined) { updates.push('category = ?'); params.push(category); }
        if (hasOwn(req.body, 'is_nsfw')) {
            // Admin force_nsfw cannot be overridden by streamer
            const channel = await db.getChannelByUserId(req.user.id);
            if (channel && channel.force_nsfw) {
                updates.push('is_nsfw = 1');
            } else {
                updates.push('is_nsfw = ?'); params.push(cleanBooleanFlag(req.body.is_nsfw) ? 1 : 0);
            }
        }
        if (tags !== undefined) { updates.push('tags = ?'); params.push(JSON.stringify(tags)); }
        if (labels !== undefined) { updates.push('content_labels = ?'); params.push(JSON.stringify(contentLabels.confirmed(stream.content_labels, labels))); }

        const update = async () => {
            if (updates.length) await db.run(`UPDATE streams SET ${updates.join(', ')} WHERE id = ? AND user_id = ?`, [...params, stream.id, stream.user_id]);
        };
        if (titleRollout.allows(stream.user_id) && title !== undefined && stream.managed_stream_id) {
            if (!await manualTitles.session({ stream, title, update })) return res.status(409).json({ error: 'Stream changed, try again' });
        } else {
            await update();
            if (title && title !== stream.title) {
                try { await require('./auto-title').record({ userId: stream.user_id, msId: stream.managed_stream_id || null, streamId: stream.id, title, source: 'streamer' }); } catch { /* the history is not the save */ }
            }
        }

        const updated = await db.getStreamById(req.params.id);
        if ((title || category) && stream.managed_stream_id && require('../openre/openre-client').enabled()) {
            const slot = await db.getManagedStreamById(stream.managed_stream_id);
            require('../openre/one-title').send(slot, { title, category }, { by: req.user.id }).catch((err) => console.warn('[OneTitle]', err.message));
        }
        res.json({ stream: updated });
    } catch (err) {
        console.error('[Streaming]', err.message);
        res.status(500).json({ error: 'Failed to update stream' });
    }
});

// ── End a Stream ─────────────────────────────────────────────
router.delete('/:id', requireAuth, async (req, res) => {
    try {
        const stream = await db.getStreamById(req.params.id);
        if (!stream) return res.status(404).json({ error: 'Stream not found' });
        // Ending someone else's broadcast is the owner's alone (plan §K.12, the owner 11-13: "only the owner can end
        // someone's broadcast"); staff still edit and moderate a stream (staffMayModerate), they do not end it.
        if (stream.user_id !== req.user.id && !isSiteOwner(req.user)) {
            return res.status(403).json({ error: stream.user_id !== req.user.id && await staffMayModerate(req.user, stream.user_id) ? "Only the owner can end someone's broadcast" : 'Not your stream' });
        }

        await db.endStream(stream.id, stream.user_id === req.user.id ? 'streamer' : 'staff');
        // OBS through OpenRestream's door: OpenRestream closes it there, or it would push again (not waited for).
        require('./rtmp-door').soon((door) => door.endStream(stream, 'ended'));

        // Stop server-side recording (RTMP is handled in rtmp-server.js, but JSMPEG needs it here)
        if (stream.protocol === 'jsmpeg') {
            recorder.stopRecording(stream.id);
        }

        // Auto-finalize VOD recording server-side (catches cases where client didn't finalize)
        recorder.finalizeStream(stream.id).catch(err => {
            console.warn(`[VOD] Auto-finalize on stream end failed for ${stream.id}:`, err.message);
        });

        const user = await db.getUserById(stream.user_id);
        const endKey = stream.managed_stream_key || user.stream_key;
        if (stream.protocol === 'jsmpeg') {
            jsmpegRelay.destroyChannel(endKey);
        } else if (stream.protocol === 'webrtc') {
            webrtcSFU.closeRoom(`stream-${stream.id}`);
        }

        // End any active group call / remove stream voice channel
        await callsAuthority.removeStreamChannel(stream.id);

        chatRelayService.stopForStream(stream.id);
        try { require('../integrations/ai-chatbot-service').stopForStream(stream.id); } catch { /* non-critical */ }
        // End is an end: the feed to OpenRestream ends there too, also one it holds while the encoder is away. Not
        // reached there, a held one stays held (live-feed.js endHeld), so End now in the Restream tab can end it.
        await require('../openre/live-feed').ended(stream).catch((err) => console.warn(`[Streams] stream ${stream.id}: ending its feed there failed: ${err.message}`));

        // Close signaling room and notify viewers
        const broadcastServer = require('./broadcast-server');
        broadcastServer.endStream(stream.id);

        res.json({ message: 'Stream ended' });
    } catch (err) {
        console.error('[Streaming]', err.message);
        res.status(500).json({ error: 'Failed to end stream' });
    }
});

// ── Get Streaming Endpoint Info ──────────────────────────────
router.get('/:id/endpoint', requireAuth, async (req, res) => {
    try {
        const stream = await db.getStreamById(req.params.id);
        if (!stream) return res.status(404).json({ error: 'Stream not found' });
        if (stream.user_id !== req.user.id) {
            return res.status(403).json({ error: 'Not your stream' });
        }

        const user = await db.getUserById(stream.user_id);
        // Use managed stream key from the JOIN, else fallback to user key
        const msKey = stream.managed_stream_key || user.stream_key;
        let endpoint = {};

        const hostname = config.host === '0.0.0.0' ? req.hostname : config.host;

        if (openreAuthority.OPENRE_PROTOCOLS.has(stream.protocol) && await openreAuthority.slotIsOpenre(stream.managed_stream_id)) {
            // OpenRestream ingests this slot: its server URL for the slot's protocol, the hint of its key
            // (never the key). No Live relay channel, room or recorder is set up for it.
            const slot = await openreAuthority.slotById(stream.managed_stream_id);
            const ingest = await openreAuthority.ingestFor(slot, await require('../auth/identity-sync').subjectOf(slot.user_id)).catch(() => ({}));
            const serverUrl = stream.protocol === 'webrtc' ? { whipUrl: ingest.whip_url || null }
                : stream.protocol === 'jsmpeg' ? { jsmpegUrl: ingest.jsmpeg_url || null }
                    : { rtmpUrl: ingest.rtmp_url || null };
            endpoint = {
                ...serverUrl,
                streamKey: null,
                streamKeyHint: ingest.stream_key_hint || 'Press Regenerate to get your OpenRe.Stream stream key',
                keyManagedBy: 'openre',
                ...(stream.protocol === 'rtmp' ? { flvUrl: streamOffers.flvPath(stream) } : {}),
            };
            return res.json({ endpoint, stream_key: null });
        }

        if (stream.protocol === 'jsmpeg') {
            // The recording starts at the publisher's first media (recorder.startOnJsmpegMedia), not here.
            endpoint = jsmpegRelay.getChannelInfo(msKey) || await jsmpegRelay.createChannel(msKey);

            const jsmpegOrigin = new URL(config.jsmpeg.publicUrl || `http://${hostname}`);
            const videoUrl = new URL(`${msKey}/640/480/`, jsmpegOrigin);
            videoUrl.port = endpoint.videoPort;
            const urlHD = new URL(`${msKey}/1280/720/`, jsmpegOrigin);
            urlHD.port = endpoint.videoPort;
            const audioUrl = new URL(`${msKey}/`, jsmpegOrigin);
            audioUrl.port = endpoint.audioPort;
            endpoint.videoServer = videoUrl.origin;
            endpoint.audioServer = audioUrl.origin;
            const lowLatencyFlags = '-fflags nobuffer -flags low_delay -probesize 32 -analyzeduration 0 -muxdelay 0.001 -flush_packets 1';
            endpoint.ffmpegCommand = `ffmpeg ${lowLatencyFlags} -thread_queue_size 512 -f v4l2 -framerate 24 -i /dev/video0 -thread_queue_size 512 -f alsa -i default -f mpegts -codec:v mpeg1video -s 640x480 -b:v 350k -maxrate 350k -bufsize 700k -g 12 -bf 0 -codec:a mp2 -b:a 96k -ar 44100 -ac 1 ${videoUrl}`;
            endpoint.ffmpegVideoOnly = `ffmpeg ${lowLatencyFlags} -thread_queue_size 512 -f v4l2 -framerate 24 -i /dev/video0 -f mpegts -codec:v mpeg1video -s 640x480 -b:v 350k -maxrate 350k -bufsize 700k -g 12 -bf 0 ${videoUrl}`;
            endpoint.ffmpegScreen = `ffmpeg ${lowLatencyFlags} -thread_queue_size 512 -f x11grab -s 1920x1080 -r 20 -i :0.0 -thread_queue_size 512 -f pulse -i default -f mpegts -codec:v mpeg1video -s 640x480 -b:v 450k -maxrate 450k -bufsize 900k -g 10 -bf 0 -codec:a mp2 -b:a 96k -ar 44100 -ac 1 ${videoUrl}`;
            endpoint.ffmpegOBS = `ffmpeg ${lowLatencyFlags} -thread_queue_size 512 -f v4l2 -framerate 24 -i /dev/video2 -thread_queue_size 512 -f pulse -i default -f mpegts -codec:v mpeg1video -s 640x480 -b:v 450k -maxrate 450k -bufsize 900k -g 12 -bf 0 -codec:a mp2 -b:a 96k -ar 44100 -ac 1 ${videoUrl}`;
            endpoint.ffmpegAudioOnly = `ffmpeg ${lowLatencyFlags} -thread_queue_size 512 -f alsa -i default -f mpegts -codec:a mp2 -b:a 96k -ar 44100 -ac 1 ${audioUrl}`;
            endpoint.ffmpegHD = `ffmpeg ${lowLatencyFlags} -thread_queue_size 512 -f v4l2 -video_size 1280x720 -framerate 30 -i /dev/video0 -thread_queue_size 512 -f alsa -i default -f mpegts -codec:v mpeg1video -s 1280x720 -b:v 1200k -maxrate 1200k -bufsize 2400k -r 30 -g 15 -bf 0 -codec:a mp2 -b:a 128k -ar 44100 -ac 2 ${urlHD}`;
        } else if (stream.protocol === 'webrtc') {
            const { whipUrlBase, whipUrlSource, whipUrlWarning } = resolveWhipUrlBase(config, req);
            endpoint = {
                roomId: `stream-${stream.id}`,
                signalingUrl: `/ws/broadcast?streamId=${stream.id}`,
                whipUrlBase,
                whipUrlSource,
                ...(whipUrlWarning ? { whipUrlWarning } : {}),
            };
        } else if (stream.protocol === 'rtmp') {
            const rtmpHost = config.rtmp.host || (() => {
                try { return new URL(config.baseUrl).hostname; } catch { return hostname; }
            })();
            // Standard port stays implicit → rtmp://ingest.openvibe.live/live
            const rtmpPortSuffix = config.rtmp.publicPort === 1935 ? '' : `:${config.rtmp.publicPort}`;
            endpoint = {
                rtmpUrl: `rtmp://${rtmpHost}${rtmpPortSuffix}/live`,
                streamKey: msKey,
                flvUrl: streamOffers.flvPath(stream),
            };
        }

        res.json({ endpoint, stream_key: msKey });
    } catch (err) {
        console.error('[Streaming]', err.message);
        if (err.status === 503) return res.status(503).json({ error: err.message });
        res.status(500).json({ error: 'Failed to get endpoint' });
    }
});

// ── Stream Heartbeat (fallback keepalive) ───────────────────────
// Most live streams are kept alive by actual ingest activity (RTMP session,
// active WHIP session, or connected WebRTC producer). This route is a
// fallback for cases where the browser must keep the stream record fresh
// while the ingest path is still coming online.

// ── Client diagnostic log ────────────────────────────────────
// Records browser-side errors that occur during stream creation so we can
// see them in server logs without needing access to the user's console.
// 12-13 (the owner: "improve our logs and device info … across all operating systems and devices"): a go-live that
// worked says so too (kind ok), with how long the camera took, whether the preview's camera was handed over, the
// connection, the browser's device hints and the camera as it opened; a failed one adds the browser's own reasons. The
// country is Cloudflare's (cf-ipcountry); no address is ever logged.
/**
 * Each step of going live in ms since Go live (12-13: two go-lives on Android over mobile data took 12 s and nothing said
 * which step): "steps=perm:40,create:900,tabs:950,capture:11800". Only short lowercase names and numbers, at most eight.
 */
function goLiveStepsText(steps) {
    if (!steps || typeof steps !== 'object' || Array.isArray(steps)) return '';
    const parts = Object.entries(steps).filter(([k, v]) => /^[a-z]{2,12}$/.test(k) && v !== null && v !== '' && Number.isFinite(Number(v))).slice(0, 8)
        .map(([k, v]) => `${k}:${Math.max(0, Math.min(600000, Math.round(Number(v))))}`);
    return parts.length ? `steps=${parts.join(',')}` : '';
}

router.post('/diag-log', optionalAuth, (req, res) => {
    const b = req.body || {};
    const user = req.user ? `user=${req.user.id}` : 'anon';
    const clip = (v, n) => String(v == null ? '' : v).replace(/[\r\n]+/g, ' ').slice(0, n);
    const json = (v, n) => { try { return clip(JSON.stringify(v), n); } catch { return ''; } };
    const extra = [
        b.ms_since_go_live != null ? `ms=${Number(b.ms_since_go_live) || 0}` : '',
        b.visible ? `visible=${clip(b.visible, 10)}` : '',
        b.handed_over != null ? `handed_over=${b.handed_over ? 1 : 0}` : '',
        goLiveStepsText(b.steps),
        b.net ? `net=${json(b.net, 80)}` : '',
        b.device ? `device=${json(b.device, 160)}` : '',
        b.cores ? `cores=${Number(b.cores) || 0}` : '',
        b.memory ? `mem=${Number(b.memory) || 0}` : '',
        b.camera ? `camera=${json(b.camera, 80)}` : '',
        `cc=${clip(req.get('cf-ipcountry') || '-', 3)}`,
        Array.isArray(b.causes) && b.causes.length ? `causes=${json(b.causes.slice(0, 6), 400)}` : '',
    ].filter(Boolean).join(' ');
    // kind away (12-13): the studio came back from another app while live, after away_ms, and what became of the camera
    // (ok, reopened, recovery, off, screen, none, busy): a paused picture is told from a failing camera.
    // kind cam (12-14): what the camera did while live (an end, mute or unmute, a switch or reopen, a stuck camera or
    // encoder and its heal, a black reading checked against a real frame), the track's state and size beside it.
    // kind ready (12-14): the server has the picture; its steps go on past capture: signal, sfu, transport, produce.
    const what = b.kind === 'ok' ? 'ok'
        : b.kind === 'ready' ? 'ready'
        : b.kind === 'away' ? `away s=${Math.round((Number(b.away_ms) || 0) / 1000)} camera=${clip(String(b.camera_state || '').replace(/[^a-z]/g, ''), 12) || '-'}`
            : b.kind === 'cam' ? `cam ev=${clip(String(b.event || '').replace(/[^a-z0-9-]/gi, ''), 24) || '-'}${b.live_s != null ? ` live_s=${Number(b.live_s) || 0}` : ''} track=${json(b.track, 200)}${b.detail ? ` detail=${json(b.detail, 200)}` : ''}`
                : `err="${clip(b.error_name, 40)}: ${clip(b.error_message, 160)}"`;
    // The network it came from (12-13): ASN, its name and country from Tools' offline IP database over loopback
    // (streamer-network.js); the address itself goes nowhere and is never logged. The answer first, the line after.
    const line = (network) => `[BroadcastDiag] ${user} stream=${clip(b.stream_id, 12)} ${what} method=${clip(b.method, 12)}/${clip(b.sub, 12)}/${clip(b.browser_source, 12)} ${extra}${network ? ` ${network}` : ''} ua=${clip(b.ua, 160)}`;
    res.json({ ok: true });
    const streamerNetwork = require('./streamer-network');
    streamerNetwork.networkOf(streamerNetwork.addressOf(req)).then((n) => console.warn(line(streamerNetwork.describe(n))), () => console.warn(line('')));
});

// Broadcast timeline events (Task AA): the broadcaster's studio reports device/orientation/source/
// reconnect changes here; forwarded to OpenVibe.Chat's timeline ingress (chat_timeline_events,
// scope 'stream') and rate-limited to one card a minute per kind per stream. The last device is
// persisted by logical broadcast so a fresh studio on another device emits the switch card.
/** The durable broadcast key for a stream; a lookup failure must never fall back to a different key for writes. */
async function broadcastKeyFor(stream, { onlyCurrent = false, persist = true } = {}) {
    if (!stream) return null;
    const key = broadcastEvents.broadcastKey(stream);
    if (stream.broadcast_id == null) {
        const id = await db.resolveStreamBroadcastId(stream, { onlyCurrent, persist });
        if (id == null) {
            if (!persist) return key;
            const err = new Error(onlyCurrent ? 'Stream is no longer the active part' : 'Broadcast identity unresolved');
            err.status = onlyCurrent ? 409 : 500;
            throw err;
        }
        if (!persist) return broadcastEvents.broadcastKey({ ...stream, broadcast_id: id }) || key;
        stream.broadcast_id = id;
    }
    return broadcastEvents.broadcastKey(stream) || key;
}
async function attachBroadcastDevice(stream) {
    if (!stream) return stream;
    const legacyKey = broadcastEvents.broadcastKey({ id: stream.id });
    let key = null;
    stream.broadcast_device_pending = false;
    try {
        if (stream.broadcast_id != null) {
            key = broadcastEvents.broadcastKey(stream);
        } else {
            const id = await db.resolveStreamBroadcastId(stream, { persist: false });
            if (id != null) {
                key = broadcastEvents.broadcastKey({ ...stream, broadcast_id: id }) || legacyKey;
            } else {
                // The durable chain is still waiting for an OpenRestream predecessor's terminal proof. Its remembered
                // device cannot be chosen yet: a deliberate End would make this a fresh show. The studio waits for
                // the announcement wake, then refreshes this baseline and emits any cross-resume switch.
                const proof = await db.streamBroadcastProof(stream.id).catch(() => null);
                if (proof && proof.awaiting) {
                    stream.broadcast_device_pending = true;
                } else if (proof) {
                    // Terminal proof can commit between the identity read and the proof read: resolve again so this
                    // snapshot carries the predecessor's remembered device instead of an empty legacy baseline.
                    const resolved = await db.resolveStreamBroadcastId(stream, { persist: false });
                    if (resolved != null) key = broadcastEvents.broadcastKey({ ...stream, broadcast_id: resolved }) || legacyKey;
                }
            }
        }
    } catch { /* read the legacy device without inventing a write key */ }
    const device = stream.broadcast_device_pending ? null : await db.getBroadcastDevice(key || legacyKey, key ? legacyKey : null).catch(() => null);
    stream.broadcast_device = device;
    return stream;
}
router.post('/:id/broadcast-device', requireAuth, async (req, res) => {
    try {
        const stream = await db.getStreamById(req.params.id);
        if (!stream) return res.status(404).json({ error: 'Stream not found' });
        if (stream.user_id !== req.user.id) return res.status(403).json({ error: 'Not your stream' });
        if (!stream.is_live) return res.status(400).json({ error: 'Stream is not live' });
        const device = req.body && req.body.device;
        if (!broadcastEvents.DEVICES.has(device)) return res.status(400).json({ error: 'Invalid device' });
        const saved = await db.withActiveBroadcastPart(stream.id, stream.user_id, async () => {
            const broadcastKey = await broadcastKeyFor(stream, { onlyCurrent: true });
            await db.setBroadcastDevice(broadcastKey, device);
            return true;
        });
        if (!saved) return res.status(409).json({ error: 'Stream is no longer the active part' });
        res.json({ ok: true, device });
    } catch (err) {
        if (err && err.status === 409) return res.status(409).json({ error: 'Stream is no longer the active part' });
        console.error('[Streaming]', err.message);
        res.status(500).json({ error: 'Could not save broadcast device' });
    }
});
router.post('/:id/broadcast-event', requireAuth, async (req, res) => {
    try {
        const stream = await db.getStreamById(req.params.id);
        if (!stream) return res.status(404).json({ error: 'Stream not found' });
        if (stream.user_id !== req.user.id) return res.status(403).json({ error: 'Not your stream' });
        if (!stream.is_live) return res.status(400).json({ error: 'Stream is not live' });
        const event = broadcastEvents.normalize(req.body || {});
        if (!event) return res.status(400).json({ error: 'Invalid broadcast event' });
        // Attribution is the verified stream owner, never a browser-supplied name.
        const owner = await db.getUserById(stream.user_id).catch(() => null);
        const ownerName = owner && (owner.display_name || owner.username);
        if (ownerName) event.name = String(ownerName).replace(/[<>\u0000-\u001f]/g, '').trim().slice(0, 80);
        else delete event.name;
        // Ownership, state write and bucket claim run in one transaction under the broadcast lifecycle lock, so an
        // ending or superseded part can never pass the check and then overwrite or spend the successor's state.
        const outcome = await db.withActiveBroadcastPart(stream.id, stream.user_id, async () => {
            const broadcastKey = await broadcastKeyFor(stream, { onlyCurrent: true });
            if (event.kind === 'device') await db.setBroadcastDevice(broadcastKey, event.device);
            return { broadcastKey, allowed: broadcastEvents.allow(broadcastKey, event.kind) };
        });
        if (!outcome) return res.status(409).json({ error: 'Stream is no longer the active part' });
        if (!outcome.allowed) return res.json({ ok: true, rate_limited: true });
        // The switch record's time is the server's, never the browser's clock.
        const at = Date.now();
        event.timestamp = new Date(at).toISOString();
        // The broadcast chain key goes on only behind LIVE_CHAT_EVENT_CHAIN=1 (Chat refuses unknown fields).
        const sent = await require('../chat/chat-client').event({
            key: `live:stream-event:${stream.id}:${event.kind}:${Math.floor(at / 1000)}`,
            target: { kind: 'stream', id: stream.id },
            frame: broadcastEvents.chatFrame(stream, event),
        });
        res.json({ ok: true, sent: !!sent });
    } catch (err) {
        if (err && err.status === 409) return res.status(409).json({ error: 'Stream is no longer the active part' });
        console.error('[Streaming]', err.message);
        res.status(500).json({ error: 'Could not record broadcast event' });
    }
});

router.post('/:id/heartbeat', requireAuth, async (req, res) => {
    try {
        const stream = await db.getStreamById(req.params.id);
        // The studio's mic switch (12-17): quiet on purpose is not "no sound".
        if (stream && req.body && typeof req.body.mic === 'string' && Number(stream.user_id) === Number(req.user && req.user.id)) {
            try { require('./audio-health').setMic(stream.id, req.body.mic, stream.user_id); } catch { /* never blocks the heartbeat */ }
        }
        if (!stream) return res.status(404).json({ error: 'Stream not found' });
        if (stream.user_id !== req.user.id) {
            return res.status(403).json({ error: 'Not your stream' });
        }
        if (!stream.is_live) return res.status(400).json({ error: 'Stream is not live' });

        await db.run('UPDATE streams SET last_heartbeat = ov_now() WHERE id = ?', [stream.id]);
        res.json({ ok: true });
    } catch (err) {
        console.error('[Streaming]', err.message);
        res.status(500).json({ error: 'Heartbeat failed' });
    }
});

// ── RTMP Feed Status ─────────────────────────────────────────
router.get('/:id/rtmp-status', requireAuth, async (req, res) => {
    try {
        const stream = await db.getStreamById(req.params.id);
        if (!stream) return res.status(404).json({ error: 'Stream not found' });
        if (stream.user_id !== req.user.id && !await staffMayModerate(req.user, stream.user_id)) {
            return res.status(403).json({ error: 'Not your stream' });
        }
        if (stream.protocol !== 'rtmp') {
            return res.status(400).json({ error: 'Not an RTMP stream' });
        }
        const mirrored = await openreMirror.sessionForStream(stream.id);
        if (mirrored) {
            return res.json({ receiving: mirrored.state === 'live', connected_at: mirrored.started_at, managed_by: 'openre' });
        }
        const rtmpKey = stream.managed_stream_key || (await db.getUserById(stream.user_id))?.stream_key;
        const rtmpServer = require('./rtmp-server');
        const status = rtmpServer.getStatus(rtmpKey);
        // Waiting, and OBS was refused for its video (obs-refused.js): the owner's card says why, nobody else's.
        if (!status.receiving && stream.user_id === req.user.id) {
            const mine = await require('./obs-refused').forAccount(req.user.id);
            const slot = stream.managed_stream_id == null ? null : Number(stream.managed_stream_id);
            status.refused = (mine.find((r) => r.managed_stream_id === slot) || {}).words || null;
        }
        res.json(status);
    } catch (err) {
        console.error('[Streaming]', err.message);
        res.status(500).json({ error: 'Failed to check RTMP status' });
    }
});

// ── Follow/Unfollow Streamer ─────────────────────────────────
// Network owns follows (ADR-030, plan T2): a click follows or unfollows there, and the answer (following, the
// follower count) is Network's. Network sends the FOLLOW notification; Live adds the OpenCoins and the PowerChat
// alert for a follow Network says this click started (never for a repeat of a follow Network already had).
async function toggleFollow(req, res, streamerId) {
    const follows = require('../social/network-follows');
    const w = await follows.set(req.user.id, streamerId, !await follows.isFollowing(req.user.id, streamerId));
    if (!w.ok) {
        if (w.detail) console.warn('[Streaming] follow:', w.detail);
        return res.status(w.status).json({ error: w.error });
    }
    if (w.started) {
        // Award OpenCoins for following
        try {
            const openvibeCoins = require('../monetization/opencoins');
            openvibeCoins.awardFollow(req.user.id, streamerId).catch(() => console.warn('[Streaming] follow award failed'));
        } catch { console.warn('[Streaming] follow award failed'); /* non-critical */ }
        // Fire a PowerChat follow alert for the streamer (follows:write).
        try {
            const follower = await db.getUserById(req.user.id);
            await require('../integrations/powerchat-platform').forwardFollow(streamerId, {
                followerName: follower?.display_name || follower?.username || 'Someone',
                externalId: 'u' + req.user.id,
            });
        } catch { /* non-critical */ }
    }
    res.json({ following: w.following, count: w.count });
}

router.post('/:id/follow', requireAuth, async (req, res) => {
    try {
        const stream = await db.getStreamById(req.params.id);
        if (!stream) return res.status(404).json({ error: 'Stream not found' });
        await toggleFollow(req, res, stream.user_id);
    } catch (err) {
        console.error('[Streaming]', err.message);
        res.status(500).json({ error: 'Failed to follow/unfollow' });
    }
});

// ── Follow/Unfollow by Username ──────────────────────────────
router.post('/channel/:username/follow', requireAuth, async (req, res) => {
    try {
        const user = await require('../auth/usernames').activeUser(req.params.username, req.body?.subject_id);
        if (!user) return res.status(404).json({ error: 'User not found' });
        await toggleFollow(req, res, user.id);
    } catch (err) {
        console.error('[Streaming]', err.message);
        res.status(500).json({ error: 'Failed to follow/unfollow' });
    }
});

// ── RTMP FLV Proxy ───────────────────────────────────────────
// Proxies HTTP-FLV from the internal NMS server so the browser fetches
// from the same HTTPS origin, avoiding CSP / mixed-content issues.
// The picture of a stream read by its number asks what every such read asks (stream-gate.js unlistedStreamClosed): a
// named unlisted slot's opens with its name (?slot=, which offers.flvPath puts in the link), and a private agent stream's
// or a deleted hidden slot's to its streamer and staff only.
router.get('/rtmp-proxy/:streamId.flv', optionalAuth, async (req, res) => {
    try {
        const stream = await db.getStreamById(req.params.streamId);
        if (!stream || !stream.is_live || stream.protocol !== 'rtmp' || unlistedStreamClosed(req, stream)) {
            return res.set('Cache-Control', 'no-store').status(404).end();
        }
        let url;
        const mirrored = await openreMirror.sessionForStream(stream.id);
        if (mirrored) {
            // An OpenRestream session: pull HTTP-FLV from the OpenRestream worker that holds it, as named by
            // OpenRestream's playback descriptor (a loopback URL on this host; no key in it).
            if (mirrored.state !== 'live') return res.status(404).end();
            const pb = await require('../openre/openre-client').playback(mirrored.session_id).catch(() => null);
            if (!pb || !pb.flv || !/^http:\/\/127\.0\.0\.1:\d+\/live\/ses_[0-9A-Z]+\.flv$/.test(pb.flv.internal_url)) return res.status(502).end();
            url = pb.flv.internal_url;
        } else {
            const flvKey = stream.managed_stream_key || (await db.getUserById(stream.user_id))?.stream_key;
            if (!flvKey) return res.status(404).end();
            const nmsPort = config.rtmp.port + 8000;
            url = `http://127.0.0.1:${nmsPort}/live/${flvKey}.flv`;
        }

        if (req.destroyed) return undefined; // the viewer left while OpenRe.Stream was asked
        const http = require('http');
        const upstream = http.get(url, (nmsRes) => {
            if (nmsRes.statusCode !== 200) {
                res.status(502).end();
                nmsRes.resume();
                return;
            }
            res.writeHead(200, {
                'Content-Type': 'video/x-flv',
                'Cache-Control': 'no-cache, no-store',
                'Transfer-Encoding': 'chunked',
                'Access-Control-Allow-Origin': '*',
            });
            nmsRes.pipe(res);
        });
        upstream.on('error', () => res.status(502).end());
        req.on('close', () => upstream.destroy());
    } catch (err) {
        console.error('[FLV Proxy]', err.message);
        if (!res.headersSent) res.status(500).end();
    }
});

// Always on (LIVE_RERUNS): the rerun OpenRestream plays on the channel now, only while the channel answer says `rerun`.
router.get('/channel/:username/rerun.flv', (req, res) => require('../openre/rerun-player').route(req, res));

router._attachBroadcastDevice = attachBroadcastDevice;

module.exports = router;
