/**
 * OpenVibe.Live — WHIP (WebRTC-HTTP Ingestion Protocol) Handler
 *
 * Implements WHIP endpoint for OBS and other WHIP-compatible encoders.
 * RFC 9725 compliant: POST (offer→answer), PATCH (trickle), DELETE (terminate).
 *
 * Also provides SDP ↔ Mediasoup bridging utilities for SFU viewer consumption
 * so web viewers can watch WHIP streams through the standard broadcast signaling.
 */

const crypto = require('crypto');
const config = require('../config');
const webrtcSFU = require('./webrtc-sfu');
const { verifyToken, resolveNetworkUser } = require('../auth/auth');
const db = require('../db/database');
const recorder = require('./recorder');

let chatRelayService;
try { chatRelayService = require('../integrations/chat-relay-service'); } catch {}

let robotStreamerService;
try { robotStreamerService = require('../integrations/robotstreamer-service'); } catch {}

let sdpTransform;
try {
    sdpTransform = require('sdp-transform');
} catch {
    console.warn('[WHIP] sdp-transform not installed — WHIP endpoint disabled');
}

// Active WHIP ingestion sessions: resourceId → session info
const sessions = new Map();

function generateResourceId() {
    return crypto.randomBytes(16).toString('hex');
}

function normalizeOrigin(value) {
    if (!value || typeof value !== 'string') return null;
    try {
        return new URL(value).origin;
    } catch {
        return null;
    }
}

function buildWhipResourceUrl(req, streamId, resourceId) {
    // The session resource lives on the host the client just reached us on. Encoders keep
    // the WHIP URL they were configured with (openvibe.live, whip.openvibe.live, …) long
    // after the advertised host changes, and a Location on a different host would send
    // their PATCH/DELETE somewhere they may not resolve or allowlist. Only fall back to
    // the configured public origin when the request carries no usable Host.
    const requestOrigin = (typeof req?.get === 'function' && req.get('host'))
        ? normalizeOrigin(`${req.protocol || 'https'}://${req.get('host')}`)
        : null;
    const baseUrl = requestOrigin
        || normalizeOrigin(config.whip?.publicUrl || config.webrtc?.publicUrl || config.baseUrl);
    return buildWhipResourceUrlOn(baseUrl, streamId, resourceId);
}

/** `/whip/<streamId>/<resourceId>`, or another path form (an agent stream's `/whip/agent/<id>/<resource>`) on `baseUrl`. */
function buildWhipResourceUrlOn(baseUrl, streamId, resourceId, basePath = '/whip') {
    try {
        return new URL(`${basePath}/${streamId}/${resourceId}`, baseUrl).toString();
    } catch {
        return `${basePath}/${streamId}/${resourceId}`;
    }
}

// ── CORS ─────────────────────────────────────────────────────
// WHIP is authenticated by the stream key (path / Bearer / ?key=) and never by a
// cookie or browser session, so the endpoint can safely be opened to *every* origin.
// That is what lets a purely static site (GitHub Pages, a local index.html, a
// Cloudflare Pages app…) publish straight from `RTCPeerConnection` + `fetch()` with
// no backend of its own — see docs/whip.md. The global CORS middleware in
// server/index.js is credentialed and allowlisted (it protects the cookie-authenticated
// /api routes), so /whip/* is exempted from it and handled here instead.
//
// `Location` must be exposed or a browser cannot read the resource URL it needs for
// PATCH/DELETE; `X-WHIP-ERROR` is exposed so a client can show the machine-readable
// error code instead of a bare status.
const WHIP_CORS_HEADERS = Object.freeze({
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'POST, PATCH, DELETE, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization, If-Match',
    'Access-Control-Expose-Headers': 'Location, X-WHIP-ERROR',
    'Access-Control-Max-Age': '86400',
    // Helmet defaults CORP to same-origin; a CORS-mode fetch is not subject to it,
    // but be explicit so nothing upstream can turn the response opaque.
    'Cross-Origin-Resource-Policy': 'cross-origin',
});

function applyWhipCorsHeaders(res) {
    for (const [name, value] of Object.entries(WHIP_CORS_HEADERS)) {
        res.set(name, value);
    }
    return res;
}

/**
 * Express middleware for everything under /whip. Stamps the open CORS headers on the
 * response up-front (so error responses from the handlers carry them too) and answers
 * preflights directly.
 */
function whipCors(req, res, next) {
    applyWhipCorsHeaders(res);
    if (req.method === 'OPTIONS') {
        return res.status(204).end();
    }
    next();
}

function buildWhipResponseHeaders(req, streamId, resourceId, basePath = '/whip') {
    const origin = (typeof req?.get === 'function' && req.get('host'))
        ? normalizeOrigin(`${req.protocol || 'https'}://${req.get('host')}`)
        : null;
    const baseUrl = origin || normalizeOrigin(config.whip?.publicUrl || config.webrtc?.publicUrl || config.baseUrl);
    return {
        Location: buildWhipResourceUrlOn(baseUrl, streamId, resourceId, basePath),
        'Access-Control-Expose-Headers': WHIP_CORS_HEADERS['Access-Control-Expose-Headers'],
    };
}

function sendWhipError(res, status, code, message) {
    res.status(status)
        .set('X-WHIP-ERROR', code)
        .json({ error: message, error_code: code });
}

/**
 * Consult the per-protocol ingest authority before accepting a publisher: a slot (or personal
 * key) ingested by OpenRestream publishes WHIP to OpenRestream, never to Live.
 */
async function refusedByOpenre(slotId, userId) {
    const managedStream = slotId ? await db.getManagedStreamById(slotId) : null;
    const user = managedStream || !userId ? null : await db.getUserById(userId);
    if (!await require('../openre/authority').refusesLiveIngest({ managedStream, user, protocol: 'webrtc' })) return false;
    console.log(`[WHIP] Rejected: ${managedStream ? `slot ${managedStream.id}` : `personal key of user ${userId}`} is ingested by OpenRestream`);
    return true;
}

function logWhipStage(stage, streamId, info = {}) {
    const details = Object.entries(info)
        .filter(([, value]) => value !== undefined && value !== null)
        .map(([key, value]) => `${key}=${value}`)
        .join(' ');
    console.log(`[WHIP] [${stage}] stream=${streamId} ${details}`);
}

function findSessionsByStreamId(streamId) {
    const matches = [];
    for (const [resourceId, session] of sessions.entries()) {
        if (session.streamId === streamId) matches.push({ resourceId, session });
    }
    return matches;
}

// One owner at a time for a stream's WHIP lifecycle: an offer registering its session (admission) and Live ending the
// stream (termination) run one after the other, never interleaved. Until 12-27 a reconnect that registered while the
// last session's end was tearing the stream down was ended with it: its stream marked over, its room and transport
// closed under a session still tracked. Now an end never meets a session that came after its turn: an offer admitted
// first is the replacement (the end sees it and leaves the stream to it), one that comes during the end waits, finds
// the stream over and is published into the slot's next session instead. streamId → the tail of its chain.
const streamLifecycles = new Map();
// What runWhipOffer answers, without a response, when its stream ended before its session was registered.
const STREAM_ENDED = Symbol('whip_stream_ended');

async function withStreamLifecycle(streamId, fn) {
    const prev = streamLifecycles.get(streamId) || Promise.resolve();
    let release;
    const mine = new Promise((resolve) => { release = resolve; });
    const tail = prev.then(() => mine);
    streamLifecycles.set(streamId, tail);
    await prev;
    try {
        return await fn();
    } finally {
        release();
        if (streamLifecycles.get(streamId) === tail) streamLifecycles.delete(streamId);
    }
}

/**
 * Register an offer's session under the stream's lifecycle. The row is read again there: a stream that ended while
 * the offer was on its way (or waited here for that end) answers STREAM_ENDED and `register` is never called.
 */
async function admitWhipSession(streamId, register) {
    return withStreamLifecycle(streamId, async () => {
        const current = await db.getStreamById(streamId);
        if (!current || !current.is_live) return STREAM_ENDED;
        return register();
    });
}

const _WHIP_KEEPALIVE_INTERVAL_MS = 30000;
// ICE consent is off for WHIP (OBS never answers it), so an encoder that crashes or loses its network leaves no sign
// but this: not one packet arrives. A sender that is there always sends some (sound reports, even with a frozen or
// muted picture). Dead air (server/streaming/dead-air.js, 30 minutes) is for a sender that is there and shows nothing.
const _WHIP_GONE_MS = 120000;

/**
 * Close every WHIP session of a stream that Live is ending for its own reasons (dead air, a lost heartbeat): the
 * producers and transport go, the keepalive stops touching the stream's heartbeat, and the client learns it is over
 * when its connection fails. The stream itself is the caller's to end, with its reason (no endActiveWhipStream here).
 * 2026-10-23: stream 2718's client stayed connected and silent for 9 hours; ending only the row would have left its
 * session in place.
 */
async function endSessionsForStream(streamId, reason = 'stream_ended') {
    const found = findSessionsByStreamId(streamId);
    for (const { resourceId } of found) await cleanupSession(resourceId, { endStreamIfNoActiveSessions: false, reason });
    return found.length;
}

async function cleanupExistingSessionsForStream(streamId) {
    for (const { resourceId } of findSessionsByStreamId(streamId)) {
        console.log(`[WHIP] Cleaning existing WHIP session ${resourceId} for stream ${streamId}`);
        await cleanupSession(resourceId, { endStreamIfNoActiveSessions: false, reason: 'replace' });
    }
}

async function touchWhipHeartbeat(streamId, reason = 'whip_session') {
    if (!streamId) return;
    // Called from a keepalive timer: a throw there would exit the process (see server/index.js).
    try {
        await db.run('UPDATE streams SET last_heartbeat = ov_now() WHERE id = ?', [streamId]);
    } catch (e) { console.warn(`[WHIP] heartbeat for stream ${streamId} (${reason}) failed: ${e.message}`); }
}

// findSessionsByStreamId answers { resourceId, session } pairs: the ICE state is the session's. Until 12-27 this read
// the pair's (always undefined), so closing one session ended the stream under a connected sibling.
function hasActiveSessionsForStream(streamId) {
    return findSessionsByStreamId(streamId).some(({ session }) => session.iceReady === true);
}

function ensureWhipHeartbeatTimer(session) {
    if (!session || session.heartbeatTimer || !session.iceReady) return;
    // A throw from a timer would exit the process (see server/index.js).
    session.heartbeatTimer = setInterval(() => {
        whipKeepaliveTick(session).catch(err => console.warn(`[WHIP] keepalive for stream ${session.streamId} failed: ${err.message}`));
    }, _WHIP_KEEPALIVE_INTERVAL_MS);
}

/**
 * One keepalive beat of a session: touch the stream's heartbeat, or close the session once its sender is gone. A
 * quiet session ends the stream only when it was the stream's last session: a second one (a reconnect that raced the
 * first, its ICE still settling) is the encoder that is there, and ending the stream would close its room under it.
 * If that one never connects, its own ICE failure or the lost heartbeat ends the stream. A browser studio may publish
 * into the same stream beside the encoder: while anything else is on air in its room, the stream stays.
 */
async function whipKeepaliveTick(session, now = Date.now()) {
    if (!sessions.has(session.resourceId) || !session.iceReady) {
        if (session.heartbeatTimer) {
            clearInterval(session.heartbeatTimer);
            session.heartbeatTimer = null;
        }
        return;
    }
    if (await senderGone(session, now)) {
        if (!sessions.has(session.resourceId)) return; // closed while the stats were read
        console.warn(`[WHIP] No packet from stream ${session.streamId} (session ${session.resourceId}) for ${Math.round(_WHIP_GONE_MS / 1000)} s: its sender is gone`);
        await cleanupSession(session.resourceId, { endStreamIfNoActiveSessions: false, reason: 'sender_gone' });
        if (findSessionsByStreamId(session.streamId).length === 0 && !hasSfuProducers(session.streamId)) await endWhipStreamForSession(session, 'sender_gone');
        return;
    }
    await touchWhipHeartbeat(session.streamId, 'whip_keepalive');
}

/** True once a session's transport has received nothing at all for _WHIP_GONE_MS. Unknown counts as there. */
async function senderGone(session, now = Date.now()) {
    let bytes = null;
    try {
        const transport = webrtcSFU.rooms?.get(session.roomId)?.transports.get(`${session.peerId}-${session.transportId}`);
        const stats = transport && typeof transport.getStats === 'function' ? await transport.getStats() : null;
        if (stats && stats[0] && Number.isFinite(Number(stats[0].bytesReceived))) bytes = Number(stats[0].bytesReceived);
    } catch { /* closing, or a worker that is restarting */ }
    // No media plane attached: nothing can be read, and nothing arrives here either (it ends at the next attach).
    if (bytes === null && webrtcSFU.worker === null && require('../media-plane/client').enabled()) {
        if (!session.receivedAt) session.receivedAt = now;
        return now - session.receivedAt >= _WHIP_GONE_MS;
    }
    if (bytes === null || bytes !== session.receivedBytes) {
        session.receivedBytes = bytes;
        session.receivedAt = now;
        return false;
    }
    return now - session.receivedAt >= _WHIP_GONE_MS;
}

/**
 * End a live WHIP stream and everything that hangs off it, as the owner of the stream's lifecycle (no offer is
 * admitted until this is done). `replaced`, when given, is asked once the stream's row has been read: if it answers
 * true, a session that registered since the caller decided now owns the stream (an encoder that reconnected), and
 * nothing is ended. Answers false then, true otherwise.
 */
async function endActiveWhipStream(streamId, reason = 'whip_cleanup', { replaced = null } = {}) {
    return withStreamLifecycle(streamId, () => endLiveWhipStream(streamId, reason, { replaced }));
}

async function endLiveWhipStream(streamId, reason, { replaced = null } = {}) {
    const stream = await db.getStreamById(streamId);
    if (replaced && replaced()) {
        console.log(`[WHIP] Not ending stream ${streamId} (${reason}): a new WHIP session took it over`);
        return false;
    }
    if (!stream || !stream.is_live) return true;

    console.log(`[WHIP] Ending live stream ${streamId} due to WHIP session termination (${reason})`);
    try {
        await db.endStream(streamId, 'ingest_ended');
    } catch (err) {
        console.error(`[WHIP] Failed to end stream ${streamId}:`, err.message);
    }

    try { await db.computeAndCacheStreamAnalytics(streamId); } catch (err) { /* ignore */ }

    try {
        if (!recorder.isFinalizingStream(streamId)) {
            recorder.finalizeStream(streamId).catch(err => {
                console.warn(`[VOD] Finalization failed for WHIP stream ${streamId}:`, err.message);
            });
        }
    } catch (err) {
        console.warn('[VOD] WHIP end stream finalize helper failed:', err.message);
    }

    try {
        const restreamManager = require('./restream-manager');
        restreamManager.stopAllForStream(streamId);
    } catch (err) { /* ignore */ }

    try { if (robotStreamerService) robotStreamerService.stopForStream(streamId); } catch (err) { /* ignore */ }
    try { if (chatRelayService) chatRelayService.stopForStream(streamId); } catch (err) { /* ignore */ }
    try { require('../integrations/ai-chatbot-service').stopForStream(streamId); } catch (err) { /* ignore */ }
    try { require('./broadcast-server').endStream(streamId); } catch (err) { /* ignore */ }
    try { require('./whep-handler').closeAllForStream(streamId); } catch (err) { /* ignore */ }
    try { webrtcSFU.closeRoom(`stream-${streamId}`); } catch (err) { /* ignore */ }
    try { await require('./calls-authority').removeStreamChannel(streamId); } catch (err) { /* ignore */ }
    return true;
}

// ── SDP Parsing Utilities ────────────────────────────────────

/**
 * Extract DTLS parameters from a parsed SDP object.
 */
function getDtlsSetupAttribute(sdpObj) {
    if (sdpObj.setup) return String(sdpObj.setup).toLowerCase();

    for (const media of sdpObj.media || []) {
        if (media.setup) return String(media.setup).toLowerCase();
    }

    return null;
}

function selectDtlsFingerprint(fingerprints) {
    if (!Array.isArray(fingerprints) || fingerprints.length === 0) {
        throw new Error('No DTLS fingerprints available');
    }

    const normalized = fingerprints.map(fp => ({
        algorithm: String(fp.algorithm || '').toLowerCase(),
        fingerprint: fp,
    }));

    const preferred = ['sha-256', 'sha-1'];
    for (const algorithm of preferred) {
        const match = normalized.find(item => item.algorithm === algorithm);
        if (match) return match.fingerprint;
    }

    return fingerprints[0];
}

function extractDtlsParameters(sdpObj) {
    let fingerprint = sdpObj.fingerprint;
    let setup = getDtlsSetupAttribute(sdpObj);

    for (const media of sdpObj.media || []) {
        if (!fingerprint && media.fingerprint) fingerprint = media.fingerprint;
    }

    if (!fingerprint) throw new Error('No DTLS fingerprint in SDP');

    // In mediasoup, transport.connect() expects the remote endpoint's DTLS role.
    // WHIP clients/encoders are typically DTLS clients, so an offer with
    // setup=actpass or setup=active means the remote side will act as client.
    // If the offer explicitly uses setup=passive, the remote side is the DTLS
    // server and we must connect as the client.
    let role = 'client';
    if (setup === 'passive') {
        role = 'server';
    }

    return {
        role,
        fingerprints: [{
            algorithm: fingerprint.type,
            value: fingerprint.hash,
        }],
    };
}

/**
 * Extract RTP parameters from an SDP media section.
 * Matches codecs against the Mediasoup router's capabilities.
 */
function getH264ProfileIdc(profileLevelId) {
    const profile = String(profileLevelId || '').trim().toLowerCase();
    if (!/^[0-9a-f]+$/.test(profile) || profile.length < 2) return null;
    return profile.slice(0, 2);
}

function normalizeH264ProfileLevelId(offeredParams, routerParams) {
    const offProfileIdc = getH264ProfileIdc(offeredParams?.['profile-level-id']);
    const rcProfileIdc = getH264ProfileIdc(routerParams?.['profile-level-id']);
    if (!offProfileIdc || !rcProfileIdc || offProfileIdc !== rcProfileIdc) return false;
    if (routerParams?.['profile-level-id']) {
        offeredParams['profile-level-id'] = routerParams['profile-level-id'];
    }
    return true;
}

function extractRtpParameters(media, routerCapabilities, mediaIndex = 0) {
    if (!media || !media.type) return null;

    const routerCodecs = routerCapabilities.codecs || [];
    const codecs = [];
    const headerExtensions = [];
    const encodings = [];

    // Build rtpmap lookup: payloadType → codec info
    const rtpmaps = {};
    for (const rtp of media.rtp || []) {
        rtpmaps[rtp.payload] = {
            mimeType: `${media.type}/${rtp.codec}`,
            payloadType: rtp.payload,
            clockRate: rtp.rate,
            channels: rtp.encoding || undefined,
            parameters: {},
            rtcpFeedback: [],
        };
    }

    // Parse fmtp parameters
    for (const fmtp of media.fmtp || []) {
        if (rtpmaps[fmtp.payload] && fmtp.config) {
            const params = {};
            for (const part of fmtp.config.split(';')) {
                const trimmed = part.trim();
                if (!trimmed) continue;
                const eqIdx = trimmed.indexOf('=');
                if (eqIdx > 0) {
                    const key = trimmed.slice(0, eqIdx).trim();
                    const val = trimmed.slice(eqIdx + 1).trim();
                    if (key === 'profile-level-id' || key === 'sprop-parameter-sets' || key === 'level-asymmetry-allowed') {
                        params[key] = val;
                    } else {
                        params[key] = /^\d+$/.test(val) ? parseInt(val, 10) : val;
                    }
                }
            }
            rtpmaps[fmtp.payload].parameters = params;
        }
    }

    // Parse rtcp-fb
    for (const fb of media.rtcpFb || []) {
        if (rtpmaps[fb.payload]) {
            rtpmaps[fb.payload].rtcpFeedback.push({
                type: fb.type,
                parameter: fb.subtype || '',
            });
        }
    }

    // Match offered codecs against router capabilities
    const payloads = (media.payloads || '').toString().split(' ').map(Number).filter(n => !isNaN(n));
    let primaryCodec = null;

    for (const pt of payloads) {
        const offered = rtpmaps[pt];
        if (!offered) continue;

        if (offered.mimeType.toLowerCase().endsWith('/rtx')) continue;

        const match = routerCodecs.find(rc => {
            if (rc.mimeType.toLowerCase() !== offered.mimeType.toLowerCase()) return false;
            if (rc.clockRate !== offered.clockRate) return false;
            if (offered.channels && rc.channels && offered.channels !== rc.channels) return false;
            if (rc.mimeType.toLowerCase() === 'video/h264') {
                const rcProfileIdc = getH264ProfileIdc(rc.parameters?.['profile-level-id']);
                const offProfileIdc = getH264ProfileIdc(offered.parameters?.['profile-level-id']);
                if (rcProfileIdc && offProfileIdc && rcProfileIdc !== offProfileIdc) return false;
                if (rcProfileIdc && offProfileIdc) {
                    normalizeH264ProfileLevelId(offered.parameters, rc.parameters || {});
                }
            }
            return true;
        });

        if (match) {
            primaryCodec = offered;
            codecs.push(offered);
            break;
        }
    }

    if (!primaryCodec) return null;

    // Add RTX codec if present for the primary codec
    for (const pt of payloads) {
        const offered = rtpmaps[pt];
        if (!offered) continue;
        if (offered.mimeType.toLowerCase() === `${media.type}/rtx` && offered.parameters?.apt === primaryCodec.payloadType) {
            codecs.push(offered);
            break;
        }
    }

    // Header extensions: match against router capabilities
    for (const ext of media.ext || []) {
        const routerExt = (routerCapabilities.headerExtensions || []).find(re =>
            re.uri === ext.uri && (re.kind === media.type || !re.kind)
        );
        if (routerExt) {
            headerExtensions.push({
                uri: ext.uri,
                id: ext.value,
                encrypt: false,
                parameters: {},
            });
        }
    }

    function getSsrcEntries() {
        if (Array.isArray(media.ssrcs)) return media.ssrcs.filter(Boolean);
        if (media.ssrc) return [media.ssrc];
        return [];
    }

    function normalizeSsrc(value) {
        if (value === undefined || value === null) return null;
        const parsed = Number(value);
        return Number.isFinite(parsed) ? parsed : String(value);
    }

    const ssrcCandidates = getSsrcEntries();
    const mainSsrc = ssrcCandidates.find(s => s.attribute === 'cname')?.id || ssrcCandidates[0]?.id;
    let encoding = null;

    if (mainSsrc) {
        encoding = { ssrc: normalizeSsrc(mainSsrc) };
        const fidGroup = (media.ssrcGroups || []).find(g => g.semantics === 'FID' || g.semantics === 'fid');
        if (fidGroup && typeof fidGroup.ssrcs === 'string') {
            const parts = fidGroup.ssrcs.split(' ').map(s => s.trim()).filter(Boolean);
            if (parts.length >= 2 && String(normalizeSsrc(parts[0])) === String(encoding.ssrc)) {
                encoding.rtx = { ssrc: normalizeSsrc(parts[1]) };
            }
        }
    } else if (Array.isArray(media.rids) && media.rids.length > 0) {
        const ridValue = media.rids[0]?.id || media.rids[0];
        if (ridValue) encoding = { rid: String(ridValue) };
    } else if (media.rid) {
        encoding = { rid: String(media.rid) };
    }

    if (!encoding) {
        const error = new Error('No RTP encoding found in SDP media section');
        error.code = 'invalid_rtp_encoding';
        error.mediaType = media.type;
        error.mid = media.mid != null ? String(media.mid) : String(mediaIndex);
        throw error;
    }

    encodings.push(encoding);

    const rtpParameters = { codecs, headerExtensions, encodings };
    rtpParameters.mid = media.mid != null ? String(media.mid) : String(mediaIndex);
    return rtpParameters;
}

// ── SDP Answer/Offer Building ────────────────────────────────

/**
 * Build an SDP answer for a WHIP ingestion (server recvonly).
 */
function buildSdpAnswer(transport, offerSdp, producersByKind) {
    const { iceParameters, iceCandidates, dtlsParameters } = transport;
    const fingerprint = selectDtlsFingerprint(dtlsParameters.fingerprints);
    const setup = getDtlsSetupAttribute(offerSdp) === 'passive' ? 'active' : 'passive';
    // Only *accepted* m-sections go in the BUNDLE group. RFC 8843 §7.3.3 forbids listing a
    // rejected (port 0) section there, and browsers enforce it — Chrome/Firefox refuse the
    // whole answer, which is fatal for a browser publisher whose extra m-section (e.g. a
    // data channel, or a codec the router lacks) we cannot accept. OBS never checked.
    const bundledMids = [];

    const serverAddress = iceCandidates?.[0]?.ip || config.mediasoup.announcedIp || '127.0.0.1';
    const sdpObj = {
        version: 0,
        origin: { username: '-', sessionId: String(Date.now()), sessionVersion: 2, netType: 'IN', ipVer: 4, address: serverAddress },
        name: 'OpenVibe.Live',
        timing: { start: 0, stop: 0 },
        icelite: 'ice-lite',
        groups: [],
        msidSemantic: { semantic: 'WMS', token: '*' },
        media: [],
    };

    for (const [mediaIndex, offerMedia] of (offerSdp.media || []).entries()) {
        const mid = offerMedia.mid != null ? String(offerMedia.mid) : String(mediaIndex);

        const producer = producersByKind[offerMedia.type];
        if (!producer) {
            sdpObj.media.push({
                type: offerMedia.type,
                port: 0,
                protocol: offerMedia.protocol || 'UDP/TLS/RTP/SAVPF',
                // Echo the offered format list: a rejected section must still be
                // syntactically complete, and for m=application the "payload" is the
                // literal `webrtc-datachannel` token, not a number.
                payloads: String(offerMedia.payloads || '0'),
                mid,
                direction: 'inactive',
            });
            continue;
        }
        bundledMids.push(mid);

        const answerMedia = {
            type: offerMedia.type,
            port: 9,
            protocol: offerMedia.protocol || 'UDP/TLS/RTP/SAVPF',
            payloads: '',
            connection: { ip: '0.0.0.0', version: 4 },
            mid,
            iceUfrag: iceParameters.usernameFragment,
            icePwd: iceParameters.password,
            fingerprint: { type: fingerprint.algorithm, hash: fingerprint.value },
            setup,
            direction: 'recvonly',
            rtcpMux: 'rtcp-mux',
            rtp: [],
            fmtp: [],
            rtcpFb: [],
            ext: [],
            candidates: iceCandidates.map(c => {
                const cand = {
                    foundation: c.foundation,
                    component: 1,
                    transport: c.protocol.toUpperCase(),
                    priority: c.priority,
                    ip: c.ip,
                    port: c.port,
                    type: c.type,
                };
                if (c.tcpType) cand.tcptype = c.tcpType;
                return cand;
            }),
        };

        const pts = [];
        for (const codec of producer.rtpParameters.codecs) {
            pts.push(codec.payloadType);
            answerMedia.rtp.push({
                payload: codec.payloadType,
                codec: codec.mimeType.split('/')[1],
                rate: codec.clockRate,
                encoding: codec.channels,
            });
            if (codec.parameters && Object.keys(codec.parameters).length > 0) {
                answerMedia.fmtp.push({
                    payload: codec.payloadType,
                    config: Object.entries(codec.parameters).map(([k, v]) => `${k}=${v}`).join(';'),
                });
            }
            for (const fb of codec.rtcpFeedback || []) {
                answerMedia.rtcpFb.push({
                    payload: codec.payloadType,
                    type: fb.type,
                    subtype: fb.parameter || undefined,
                });
            }
        }
        answerMedia.payloads = pts.join(' ');

        for (const ext of producer.rtpParameters.headerExtensions || []) {
            answerMedia.ext.push({ value: ext.id, uri: ext.uri });
        }

        sdpObj.media.push(answerMedia);
    }

    if (bundledMids.length > 0) {
        sdpObj.groups.push({ type: 'BUNDLE', mids: bundledMids.join(' ') });
    }

    return sdpTransform.write(sdpObj);
}

// ── WHIP HTTP Handlers ───────────────────────────────────────

/**
 * Auto-create a live stream session for WHIP, mirroring RTMP prePublish behavior.
 * Returns the newly created stream record, or null on failure.
 */
async function autoCreateWhipSession(managedStream, user) {
    try {
        await db.ensureChannel(user.id);
        const result = await db.createStream({
            user_id: user.id,
            managed_stream_id: managedStream.id,
            title: managedStream.title || `${user.display_name || user.username}'s Stream`,
            description: managedStream.description || '',
            category: require('./category').pickedCategory(managedStream),   // null (nothing picked) → the AI classifies the stream
            protocol: 'webrtc',
            is_nsfw: managedStream.is_nsfw || 0,
        });
        const streamId = result.lastInsertRowid;
        await db.run('UPDATE streams SET last_heartbeat = ov_now() WHERE id = ?', [streamId]);
        await db.run(`INSERT INTO cameras (stream_id, camera_index, label, protocol) VALUES (?, 0, 'Main', 'webrtc')`, [streamId]);

        const stream = await db.getStreamById(streamId);
        console.log(`[WHIP] Auto-created live session ${streamId} for WHIP slot ${managedStream.id} (user: ${user.username})`);

        // Fire-and-forget side effects
        const liveEvents = require('./live-events');
        if (await require('./announce-gate').shouldAnnounceGoLive(stream || { id: streamId }, user)) {
            try { liveEvents.announceGoLive(stream || { id: streamId }, user); } catch { /* */ }
        }
        if (chatRelayService) {
            chatRelayService.startForStream(stream).catch(() => {});
        }
        try { require('../integrations/ai-chatbot-service').startForStream(stream); } catch { /* non-critical */ }
        setTimeout(async () => {
            const mode = await db.resolveStreamRecordingMode(stream || await db.getStreamById(streamId));
            if (mode !== 'none') {
                recorder.startRecording(streamId, 'webrtc', {}, { mode });
            }
        }, 2000);

        return stream;
    } catch (err) {
        console.error('[WHIP] Failed to auto-create session:', err.message);
        return null;
    }
}

/**
 * Open the live session for an agent stream. Unlike a slot's auto-create there is no chat relay, no AI chatbot and no
 * restream destination in S1 (an agent stream has no chat), but the recorder is the usual one: the VOD is the card's
 * recording of the work.
 */
async function createAgentSession(agent) {
    try {
        const user = await db.getUserById(agent.user_id);
        if (!user) return null;
        await db.ensureChannel(user.id);
        const result = await db.createStream({
            user_id: user.id,
            channel_id: agent.channel_id || null,
            managed_stream_id: agent.managed_stream_id,
            title: agent.title || 'Agent stream',
            description: '',
            category: null,
            protocol: 'webrtc',
            is_nsfw: 0,
        });
        const streamId = result.lastInsertRowid;
        await db.run('UPDATE streams SET last_heartbeat = ov_now() WHERE id = ?', [streamId]);
        await db.run(`INSERT INTO cameras (stream_id, camera_index, label, protocol) VALUES (?, 0, 'Main', 'webrtc')`, [streamId]);
        setTimeout(async () => {
            try {
                const stream = await db.getStreamById(streamId);
                const mode = await db.resolveStreamRecordingMode(stream || {});
                if (mode !== 'none') recorder.startRecording(streamId, 'webrtc', {}, { mode });
            } catch (err) { console.warn(`[WHIP] agent stream ${streamId} recording not started: ${err.message}`); }
        }, 2000);
        console.log(`[WHIP] Agent stream ${agent.public_id} opened session ${streamId} (user: ${user.username})`);
        return await db.getStreamById(streamId);
    } catch (err) {
        console.error('[WHIP] Agent session create failed:', err.message);
        return null;
    }
}

/** The publish ticket the request carries, and the agent stream it names (null for anything else). */
async function agentForTicket(req) {
    const header = String(req.headers.authorization || '');
    if (!header.startsWith('Bearer wpt_')) return null;
    const tickets = require('../agent-streams/tickets');
    const ticket = await tickets.findPublish(header.slice(7).trim());
    if (!ticket) return null;
    const agent = await require('../agent-streams/service').getByManagedStreamId(ticket.managed_stream_id);
    if (!agent || agent.public_id !== req.params.id) return null;
    return { ticket, agent };
}

/**
 * POST /whip/agent/:id — an agent desk publishing its screen.
 *
 * The bearer is the publish ticket (`wpt_…`), never a stream key. A ticket that does not verify, has expired, is
 * revoked or names another stream is `401 invalid_ticket`. A second session while one is up is `409 already_publishing`
 * (the desk replaces a dead session by ending it first, or by its ticket expiring). The rule that a person has one live
 * agent stream (five for the owner) is applied here, where going live actually happens.
 */
async function handleAgentWhipPost(req, res) {
    if (!sdpTransform) return sendWhipError(res, 503, 'whip_unavailable', 'WHIP not available (sdp-transform not installed)');
    try {
        const found = await agentForTicket(req);
        if (!found) {
            logWhipStage('agent_auth_fail', req.params.id, { reason: 'invalid_ticket' });
            return sendWhipError(res, 401, 'invalid_ticket', 'The publish ticket is not valid for this stream');
        }
        const { ticket, agent } = found;
        if (agent.state === 'ended') return sendWhipError(res, 401, 'invalid_ticket', 'This agent stream has ended');

        const live = await require('../agent-streams/service').liveSession(agent.managed_stream_id);
        if (live && (hasActiveSessionsForStream(live.id) || findSessionsByStreamId(live.id).length)) {
            return sendWhipError(res, 409, 'already_publishing', 'This agent stream already has a WHIP session');
        }

        const user = await db.getUserById(agent.user_id);
        if (!user) return sendWhipError(res, 401, 'user_not_found', 'Stream owner not found');
        if (user.is_banned) return sendWhipError(res, 403, 'user_banned', 'Account is banned');

        const service = require('../agent-streams/service');
        const others = (await service.countLiveByUser(user.id)) - (agent.state === 'live' ? 1 : 0);
        if (others >= service.liveLimit(user)) {
            logWhipStage('agent_auth_fail', agent.public_id, { reason: 'live.agent_stream_limit', live: others });
            return sendWhipError(res, 409, 'live.agent_stream_limit', `This account already has ${others} agent stream(s) live; the limit is ${service.liveLimit(user)}`);
        }

        let stream = live;
        if (!stream) {
            stream = await createAgentSession(agent);
            if (!stream) return sendWhipError(res, 500, 'session_create_failed', 'Failed to create the stream session');
        }
        if (await runWhipOffer(req, res, { stream, userId: user.id, agent, ticket }) === STREAM_ENDED) {
            return sendWhipError(res, 409, 'stream_not_live', 'This agent stream\'s session ended while the offer was answered');
        }
    } catch (err) {
        console.error('[WHIP] agent POST error:', err.message || err);
        sendWhipError(res, 500, 'internal_server_error', 'WHIP negotiation failed');
    }
}

/** PATCH /whip/agent/:id/:resourceId — trickle, only for the session that stream owns. */
async function handleAgentWhipPatch(req, res) {
    const session = sessions.get(req.params.resourceId);
    if (!session || session.agentStreamId !== req.params.id) return sendWhipError(res, 404, 'session_not_found', 'Session not found');
    return await handleWhipPatch(req, res);
}

/** DELETE /whip/agent/:id/:resourceId — the desk leaving; the stream ends if this was its last session. */
async function handleAgentWhipDelete(req, res) {
    const session = sessions.get(req.params.resourceId);
    if (!session || session.agentStreamId !== req.params.id) return sendWhipError(res, 404, 'session_not_found', 'Session not found');
    return await handleWhipDelete(req, res);
}

/**
 * POST /whip/:streamId — WHIP offer → answer
 *
 * Supports two auth models:
 *   1. Stream-key auth (OBS / external WHIP encoders):
 *      - Path param is the managed stream's stream_key (hex string)
 *      - Bearer token (optional, OBS sends it) must match the same key
 *      - Server looks up managed_stream → finds live session
 *   2. JWT Bearer auth (legacy / internal):
 *      - Path param is the numeric stream session ID
 *      - Bearer token is a valid JWT
 */
async function handleWhipPost(req, res) {
    if (!sdpTransform) {
        return sendWhipError(res, 503, 'whip_unavailable', 'WHIP not available (sdp-transform not installed)');
    }
    // An encoder reconnecting while its stream's last session is being ended finds the stream live, then waits for
    // that end (admitWhipSession): the second look finds the slot's next session (a stream key or slot key opens
    // one), or answers that the stream is over.
    for (let attempt = 0; attempt < 2; attempt++) {
        if (await publishWhipOffer(req, res) !== STREAM_ENDED) return;
    }
    sendWhipError(res, 409, 'stream_not_live', 'The stream ended while this offer was answered — send it again');
}

/** One look at who publishes into which stream, then its offer; STREAM_ENDED (unanswered) or anything else. */
async function publishWhipOffer(req, res) {
    try {
        const pathParam = req.params.streamId;
        const authHeader = req.headers.authorization;
        const bearerToken = (authHeader && authHeader.startsWith('Bearer '))
            ? authHeader.slice(7).trim()
            : null;

        let stream = null;
        let userId = null;

        // ── Auth strategy 1: stream-key-based (hex key in path) ──
        // OBS WHIP sends stream key both in the URL path and as Bearer token.
        // A hex string ≥16 chars that isn't purely numeric → treat as stream key.
        const isStreamKey = /^[0-9a-f]{16,}$/i.test(pathParam) && !/^\d+$/.test(pathParam);

        // ── Auth strategy 2: slot numeric ID + key auth ──
        // Path: /whip/:slotId with Bearer token = stream key or ?key= query param.
        const isSlotId = /^\d+$/.test(pathParam);
        const keyParam = req.query?.key || null;

        if (isStreamKey) {
            const managedStream = await db.getManagedStreamByStreamKey(pathParam);
            if (managedStream && managedStream.kind === 'agent') {
                // An agent stream has no stream key; it publishes at /whip/agent/<ags> with a ticket.
                logWhipStage('auth_key_fail', pathParam, { reason: 'agent_slot' });
                return sendWhipError(res, 401, 'invalid_stream_key', 'Stream key not recognized');
            }
            if (!managedStream) {
                logWhipStage('auth_key_fail', pathParam, { reason: 'stream_key_not_found' });
                return sendWhipError(res, 401, 'invalid_stream_key', 'Stream key not recognized');
            }

            // If Bearer token was sent (OBS does this), verify it matches the key
            if (bearerToken && bearerToken !== pathParam) {
                logWhipStage('auth_key_fail', pathParam, { reason: 'bearer_mismatch' });
                return sendWhipError(res, 401, 'bearer_mismatch', 'Bearer token does not match stream key');
            }

            if (await refusedByOpenre(managedStream.id, managedStream.user_id)) {
                logWhipStage('auth_key_fail', pathParam, { reason: 'stream_key_not_found' });
                return sendWhipError(res, 401, 'invalid_stream_key', 'Stream key not recognized');
            }

            userId = managedStream.user_id;
            logWhipStage('auth_key', pathParam, { user_id: userId, managed_stream_id: managedStream.id });

            // Find a live session on this managed stream
            const liveSessions = await db.getLiveStreamsByUserId(managedStream.user_id) || [];
            stream = liveSessions.find(s => s.managed_stream_id === managedStream.id);

            if (!stream) {
                // Auto-create session (like RTMP prePublish)
                const user = await db.getUserById(managedStream.user_id);
                if (!user) {
                    return sendWhipError(res, 401, 'user_not_found', 'Stream owner not found');
                }
                if (user.is_banned) {
                    return sendWhipError(res, 403, 'user_banned', 'Account is banned');
                }
                logWhipStage('auto_create', pathParam, { managed_stream_id: managedStream.id });
                stream = await autoCreateWhipSession(managedStream, user);
                if (!stream) {
                    return sendWhipError(res, 500, 'session_create_failed', 'Failed to auto-create stream session');
                }
            }
            // Dedup: end any other stale live session on this slot (keep this one) so
            // "going live twice" doesn't leave a broken duplicate tab.
            try {
                const ended = await db.endOtherLiveStreamsForSlot(managedStream.id, stream.id);
                if (ended.length) {
                    console.log(`[WHIP] Ended ${ended.length} stale duplicate session(s) on slot ${managedStream.id}: ${ended.join(',')}`);
                    for (const sid of ended) { try { require('./broadcast-server').endStream(sid); } catch { /* */ } }
                }
            } catch { /* non-critical */ }
            if (stream.protocol !== 'webrtc') {
                logWhipStage('auth_key_fail', pathParam, { reason: 'wrong_protocol', protocol: stream.protocol });
                return sendWhipError(res, 409, 'wrong_protocol',
                    `Stream protocol is ${stream.protocol}, not webrtc — change the streaming method to Browser/WHIP in the stream manager`);
            }
        }
        // ── Auth strategy 2: slot numeric ID + key (Bearer or ?key= query) ──
        else if (isSlotId && (bearerToken || keyParam)) {
            const slotId = parseInt(pathParam, 10);
            const streamKey = keyParam || bearerToken;

            // First try: slot ID + key
            const managedStream = await db.getManagedStreamById(slotId);
            if (managedStream && managedStream.kind === 'agent') {
                return sendWhipError(res, 401, 'invalid_key', 'An agent stream publishes with its ticket at /whip/agent/<id>');
            }
            if (!managedStream) {
                logWhipStage('auth_slot_fail', pathParam, { reason: 'slot_not_found' });
                return sendWhipError(res, 404, 'slot_not_found', 'Stream slot not found');
            }

            // Verify key matches slot's stream key
            if (managedStream.stream_key !== streamKey) {
                // If the Bearer is a JWT, fall through to JWT auth below
                const decoded = await verifyToken(bearerToken);
                if (decoded) {
                    const user = await resolveNetworkUser(decoded);
                    if (user) {
                        // A valid session token proves who the caller is, not that the slot is
                        // theirs. Without this check any signed-in account could POST an offer to
                        // /whip/<someone else's slot id> and autoCreateWhipSession() would happily
                        // open a session against that slot — publishing under another streamer's
                        // slot, with their title, category and NSFW flag. Ownership is the slot's
                        // user_id; a moderator on the channel is not a publisher.
                        if (managedStream.user_id !== user.id) {
                            logWhipStage('auth_slot_fail', pathParam, { reason: 'not_slot_owner', user_id: user.id, slot_id: slotId });
                            return sendWhipError(res, 403, 'not_slot_owner', 'This stream slot belongs to another account');
                        }
                        if (await refusedByOpenre(managedStream.id, user.id)) {
                            return sendWhipError(res, 401, 'invalid_key', 'Stream key or token does not match');
                        }
                        userId = user.id;
                        // Find live session for this slot owned by this user
                        const liveSessions = await db.getLiveStreamsByUserId(user.id) || [];
                        stream = liveSessions.find(s => s.managed_stream_id === slotId);
                        if (!stream) {
                            // Auto-create session
                            logWhipStage('auto_create_jwt', pathParam, { slot_id: slotId });
                            stream = await autoCreateWhipSession(managedStream, user);
                            if (!stream) return sendWhipError(res, 500, 'session_create_failed', 'Failed to auto-create stream session');
                        }
                        if (stream.protocol !== 'webrtc') return sendWhipError(res, 409, 'wrong_protocol', `Stream protocol is ${stream.protocol}, not webrtc`);
                        logWhipStage('auth_slot_jwt', pathParam, { user_id: userId, slot_id: slotId });
                    } else {
                        return sendWhipError(res, 401, 'invalid_key', 'Stream key or token does not match');
                    }
                } else {
                    logWhipStage('auth_slot_fail', pathParam, { reason: 'key_mismatch' });
                    return sendWhipError(res, 401, 'invalid_key', 'Stream key does not match this slot');
                }
            }

            if (!stream) {
                if (await refusedByOpenre(managedStream.id, managedStream.user_id)) {
                    return sendWhipError(res, 401, 'invalid_key', 'Stream key does not match this slot');
                }
                userId = managedStream.user_id;
                logWhipStage('auth_slot_key', pathParam, { user_id: userId, slot_id: slotId });

                const liveSessions = await db.getLiveStreamsByUserId(managedStream.user_id) || [];
                stream = liveSessions.find(s => s.managed_stream_id === slotId);

                if (!stream) {
                    // Auto-create session
                    const user = await db.getUserById(managedStream.user_id);
                    if (!user) return sendWhipError(res, 401, 'user_not_found', 'Stream owner not found');
                    if (user.is_banned) return sendWhipError(res, 403, 'user_banned', 'Account is banned');
                    logWhipStage('auto_create', pathParam, { slot_id: slotId });
                    stream = await autoCreateWhipSession(managedStream, user);
                    if (!stream) return sendWhipError(res, 500, 'session_create_failed', 'Failed to auto-create stream session');
                }
                if (stream.protocol !== 'webrtc') {
                    return sendWhipError(res, 409, 'wrong_protocol',
                        `Stream protocol is ${stream.protocol}, not webrtc`);
                }
            }
        }
        // ── Auth strategy 3: JWT Bearer (legacy numeric stream ID) ──
        else {
            if (!bearerToken) {
                logWhipStage('auth_fail', pathParam, { reason: 'no_bearer_token' });
                return res.status(401)
                    .set('WWW-Authenticate', 'Bearer')
                    .set('X-WHIP-ERROR', 'authentication_required')
                    .json({ error: 'Bearer token required', error_code: 'authentication_required' });
            }

            const decoded = await verifyToken(bearerToken);
            if (!decoded) {
                logWhipStage('auth_fail', pathParam, { reason: 'invalid_jwt' });
                return sendWhipError(res, 401, 'invalid_token', 'Invalid or expired token');
            }
            const user = await resolveNetworkUser(decoded);
            if (!user) {
                logWhipStage('auth_fail', pathParam, { reason: 'user_not_found' });
                return sendWhipError(res, 401, 'user_not_found', 'User not found');
            }
            userId = user.id;

            const streamId = parseInt(pathParam, 10);
            if (!streamId || isNaN(streamId)) {
                logWhipStage('auth_fail', pathParam, { reason: 'invalid_stream_id' });
                return sendWhipError(res, 400, 'invalid_stream_id', 'Invalid stream ID');
            }
            stream = await db.getStreamById(streamId);
            if (!stream) return sendWhipError(res, 404, 'stream_not_found', 'Stream not found');
            if (stream.user_id !== user.id) {   // only the streamer publishes into their own stream (never staff)
                return sendWhipError(res, 403, 'not_your_stream', 'Not your stream');
            }
            if (!stream.is_live) return sendWhipError(res, 409, 'stream_not_live', 'Stream is not live — go live first');
            if (stream.protocol !== 'webrtc') return sendWhipError(res, 409, 'wrong_protocol', 'Stream protocol must be webrtc for WHIP');
            if (await refusedByOpenre(stream.managed_stream_id, user.id)) {
                return sendWhipError(res, 401, 'invalid_token', 'Invalid or expired token');
            }
            logWhipStage('auth_jwt', pathParam, { user_id: userId });
        }

        return await runWhipOffer(req, res, { stream, userId });
    } catch (err) {
        console.error('[WHIP] POST error:', err.message || err);
        sendWhipError(res, 500, 'internal_server_error', 'WHIP negotiation failed');
    }
}

/**
 * The offer → answer path once the caller is known: SDP, transport, producers, the answer. Shared by the stream-key
 * forms and the agent-stream ticket form, which differs only in how the caller proved themselves and in the resource
 * address it answers with.
 */
async function runWhipOffer(req, res, { stream, userId, agent = null, ticket = null }) {
    try {
        const streamId = stream.id;
        if (!webrtcSFU.ready) return sendWhipError(res, 503, 'sfu_unavailable', 'WebRTC SFU unavailable');
        logWhipStage('stream_validation', streamId, { protocol: stream.protocol, live: stream.is_live });

        // Admission: the stream's lifecycle is this offer's until its session is registered (an end of the stream
        // waits for it, and this waits for an end in flight). A stream that ended meanwhile is not published into.
        const roomId = `stream-${streamId}`;
        let offerSdp = null, room = null, resourceId = null, peerId = null, session = null;
        const admitted = await admitWhipSession(streamId, async () => {
            await cleanupExistingSessionsForStream(streamId);

            // Parse SDP offer
            const offerSdpStr = req.body;
            if (!offerSdpStr || typeof offerSdpStr !== 'string') {
                return sendWhipError(res, 400, 'missing_sdp', 'Missing SDP offer in request body');
            }

            try {
                offerSdp = sdpTransform.parse(offerSdpStr);
            } catch (err) {
                console.warn('[WHIP] Invalid SDP offer:', err.message);
                return sendWhipError(res, 400, 'invalid_sdp', 'Invalid SDP offer');
            }

            const offerCandidateSummary = (offerSdp.media || []).map(media => {
                const count = Array.isArray(media.candidates) ? media.candidates.length : 0;
                return `${media.type || 'unknown'}=${count}`;
            }).join(', ');
            console.log(`[WHIP] offer candidate counts for stream ${streamId}: ${offerCandidateSummary}`);

            room = await webrtcSFU.getOrCreateRoom(roomId);
            // Check authority again after room creation in case supported ingest protocols change.
            if (await refusedByOpenre(stream.managed_stream_id, userId)) {
                return sendWhipError(res, 401, 'invalid_stream_key', 'Stream key not recognized');
            }
            logWhipStage('room_creation', streamId, { roomId });

            resourceId = generateResourceId();
            peerId = `whip-${resourceId}`;

            session = {
                streamId,
                roomId,
                peerId,
                transportId: null,
                producerIds: [],
                userId,
                createdAt: Date.now(),
                resourceId,
                iceReady: false,
                heartbeatTimer: null,
                // An agent stream owns this session: the bearer was its publish ticket, and the resource lives under
                // /whip/agent/<ags>/… so the desk's PATCH and DELETE address the same kind.
                agentStreamId: agent ? agent.public_id : null,
                agentManagedStreamId: agent ? agent.managed_stream_id : null,
                ticketId: ticket ? ticket.id : null,
            };
            sessions.set(resourceId, session);
            return session;
        });
        if (admitted === STREAM_ENDED) {
            logWhipStage('stream_validation', streamId, { live: false, reason: 'ended_before_admission' });
            return STREAM_ENDED;
        }
        if (!admitted) return; // answered inside
        await touchWhipHeartbeat(streamId, 'whip_post');

        let transportInfo;
        try {
            // Disable ICE consent timeout for WHIP ingest — OBS/libdatachannel
            // WHIP clients do not respond to RFC 7675 consent freshness checks,
            // causing mediasoup to mark ICE as disconnected after 30 s (the default).
            transportInfo = await webrtcSFU.createTransport(roomId, peerId, { iceConsentTimeout: 0, appData: { whip: planeRecord(session) } });
        } catch (err) {
            console.warn('[WHIP] Transport creation failed for stream', streamId, err.message);
            await cleanupSession(resourceId);
            logWhipStage('transport_creation', streamId, { success: false, error: err.message });
            return sendWhipError(res, 502, 'transport_creation_failed', 'WHIP transport creation failed');
        }

        session.transportId = transportInfo.id;
        const transport = room.transports.get(`${peerId}-${transportInfo.id}`);
        if (!transport) {
            console.error(`[WHIP] Transport missing after createTransport for stream ${streamId}, transport ${transportInfo.id}`);
            await cleanupSession(resourceId);
            return sendWhipError(res, 502, 'transport_creation_failed', 'WHIP transport creation failed');
        }
        logWhipStage('transport_creation', streamId, { transportId: transportInfo.id });

        try {
            const dtlsParams = extractDtlsParameters(offerSdp);
            await webrtcSFU.connectTransport(roomId, peerId, transportInfo.id, dtlsParams);
            console.log(`[WHIP] DTLS parameters accepted for stream ${streamId}, transport ${transportInfo.id}, remote_role=${dtlsParams.role}`);
        } catch (err) {
            console.warn('[WHIP] DTLS negotiation failed for stream', streamId, err.message);
            await cleanupSession(resourceId);
            logWhipStage('dtls_connect', streamId, { success: false, error: err.message });
            return sendWhipError(res, 502, 'dtls_negotiation_failed', 'DTLS negotiation failed');
        }
        logWhipStage('dtls_connect', streamId, { transportId: transportInfo.id });
        if (await refusedByOpenre(stream.managed_stream_id, userId)) {
            await cleanupSession(resourceId);
            return sendWhipError(res, 401, 'invalid_stream_key', 'Stream key not recognized');
        }

        const routerCaps = room.router.rtpCapabilities;
        const producersByKind = {};

        for (const [mediaIndex, media] of (offerSdp.media || []).entries()) {
            if (media.port === 0) continue;

            let rtpParams;
            try {
                rtpParams = extractRtpParameters(media, routerCaps, mediaIndex);
            } catch (err) {
                if (err.code === 'invalid_rtp_encoding') {
                    console.warn('[WHIP] Invalid RTP encoding in SDP:', err.message);
                    logWhipStage('rtp_parse', streamId, { kind: media.type, mid: err.mid, error: err.message });
                    await cleanupSession(resourceId);
                    return sendWhipError(res, 400, 'invalid_rtp_encoding', `Invalid RTP encoding for ${media.type}`);
                }
                throw err;
            }

            if (!rtpParams || rtpParams.codecs.length === 0) {
                console.warn(`[WHIP] No compatible codec for ${media.type} in stream ${streamId}`);
                logWhipStage('rtp_parse', streamId, { kind: media.type, success: false });
                continue;
            }
            logWhipStage('rtp_parse', streamId, { kind: media.type, mid: rtpParams.mid, encodings: JSON.stringify(rtpParams.encodings) });

            let producer;
            try {
                // At most one keyframe request every 2 s reaches the encoder (webrtc-sfu.js says why).
                producer = await transport.produce({ kind: media.type, rtpParameters: rtpParams, ...(media.type === 'video' ? { keyFrameRequestDelay: 2000 } : {}) });
            } catch (err) {
                console.warn(`[WHIP] Producer creation failed for ${media.type} in stream ${streamId}:`, err.message);
                logWhipStage('producer_creation', streamId, { kind: media.type, success: false, error: err.message });
                await cleanupSession(resourceId);
                return sendWhipError(res, 502, 'producer_creation_failed', 'Failed to create media producer');
            }
            logWhipStage('producer_creation', streamId, { kind: media.type, success: true, producerId: producer.id });

            room.producers.set(producer.id, { producer, peerId, transportId: transportInfo.id });
            // First picture or sound from this producer: the stream is a stream (streams.media_seen_at, migration 0058).
            require('./first-media').watchSfuProducer(roomId, producer);
            producersByKind[media.type] = producer;
            session.producerIds.push(producer.id);

            producer.on('transportclose', () => {
                room.producers.delete(producer.id);
                webrtcSFU.emit('producer-removed', { roomId, producerId: producer.id, kind: media.type });
            });

            webrtcSFU.emit('producer-added', { roomId, producerId: producer.id, kind: media.type, peerId });
            console.log(`[WHIP] Producer created: ${producer.id} (${media.type}) for stream ${streamId}`);
        }

        if (session.producerIds.length === 0) {
            await cleanupSession(resourceId);
            return sendWhipError(
                res,
                406,
                'no_compatible_codecs',
                'No compatible codecs — router supports VP8, H264, Opus. H265/HEVC is not supported for browser playback on this platform.'
            );
        }

        // Promote user to streamer role on first real feed ingest
        if (userId) {
            await db.ensureStreamerRoleOnFeed(userId);
        }

        let answerSdp;
        try {
            answerSdp = buildSdpAnswer(transport, offerSdp, producersByKind);
        } catch (err) {
            console.error('[WHIP] SDP answer generation failed:', err.message);
            await cleanupSession(resourceId);
            logWhipStage('answer_generation', streamId, { success: false, error: err.message });
            return sendWhipError(res, 500, 'answer_generation_failed', 'Failed to generate SDP answer');
        }
        logWhipStage('answer_generation', streamId, { producers: session.producerIds.length });

        watchWhipTransport(session, transport);

        console.log(`[WHIP] Session ${resourceId} created for stream ${streamId} (${session.producerIds.length} producer(s))`);
        logWhipStage('response_send', streamId, { resourceId, status: 201 });

        // An agent stream is publishing now: the state goes live and the ticket is bound to this session, so a second
        // desk with the same ticket is a second session (and is refused by the check above, never replacing this one).
        if (agent) {
            try {
                await require('../agent-streams/tickets').bindSession(ticket.id, resourceId);
                await require('../agent-streams/service').markPublishing(agent);
            } catch (err) { console.warn(`[WHIP] agent stream ${agent.public_id} state not marked: ${err.message}`); }
        }

        res.status(201)
            .set('Content-Type', 'application/sdp')
            .set(buildWhipResponseHeaders(req, agent ? agent.public_id : streamId, resourceId, agent ? '/whip/agent' : '/whip'))
            .send(answerSdp);

    } catch (err) {
        console.error('[WHIP] POST error:', err.message || err);
        sendWhipError(res, 500, 'internal_server_error', 'WHIP negotiation failed');
    }
}

/**
 * The ICE and DTLS of a WHIP session's transport: a failed or closed one ends the session, a disconnected one gets 15 s
 * to come back, and the first connection starts the heartbeat and what hangs off a live ingest. Called when the session
 * is made, and again for a session a media plane carried over a Live restart (adoptPlaneSessions).
 */
function watchWhipTransport(session, transport) {
    const { streamId, resourceId, roomId, transportId } = session;
    transport.on('dtlsstatechange', async (state) => {
        console.log(`[WHIP] stream=${streamId} session=${resourceId} transport=${transportId} DTLS: ${state}`);
        if (state === 'closed' || state === 'failed') {
            if (_iceGraceTimer) { clearTimeout(_iceGraceTimer); _iceGraceTimer = null; }
            await cleanupSession(resourceId);
        }
    });

    // ICE state monitoring — clean up stale WHIP sessions when ingest connectivity is lost.
    // ICE 'disconnected' is transient (network blip); 'failed' is permanent.
    // Grace timeout gives ICE restart 15 s to recover before tearing down producers.
    let _iceGraceTimer = null;
    transport.on('icestatechange', async (state) => {
        console.log(`[WHIP] stream=${streamId} session=${resourceId} transport=${transportId} ICE: ${state}`);
        if (state === 'failed') {
            if (_iceGraceTimer) { clearTimeout(_iceGraceTimer); _iceGraceTimer = null; }
            console.warn(`[WHIP] ICE failed for stream ${streamId} (session ${resourceId}) — cleaning up`);
            await cleanupSession(resourceId);
        } else if (state === 'disconnected') {
            if (!_iceGraceTimer) {
                console.warn(`[WHIP] ICE disconnected for stream ${streamId} (session ${resourceId}) — starting 15 s grace timer`);
                _iceGraceTimer = setTimeout(async () => {
                    _iceGraceTimer = null;
                    if (!sessions.has(resourceId)) return; // already cleaned up by DTLS or DELETE
                    console.warn(`[WHIP] ICE grace expired for stream ${streamId} (session ${resourceId}) — removing stale session`);
                    await cleanupSession(resourceId);
                }, 15000);
            }
        } else if (state === 'connected' || state === 'completed') {
            if (_iceGraceTimer) {
                clearTimeout(_iceGraceTimer);
                _iceGraceTimer = null;
                console.log(`[WHIP] ICE recovered to '${state}' for stream ${streamId} (session ${resourceId}) — grace timer canceled`);
            }
            if (!session.iceReady) {
                session.iceReady = true;
                await touchWhipHeartbeat(streamId, 'whip_ice_connected');
                ensureWhipHeartbeatTimer(session);
                webrtcSFU.emit('whip-ice-connected', { streamId, roomId, resourceId });
                console.log(`[WHIP] ICE connected for stream ${streamId} — notifying broadcast server`);

                // Media is flowing — start the RS integration (chat mirror +
                // native video publish) and ALL enabled restream destinations.
                // WHIP broadcasters have no browser session to start these
                // manually, so an enabled destination means "run it when live".
                const liveStream = await db.getStreamById(streamId);
                if (liveStream?.is_live) {
                    if (robotStreamerService) {
                        // We're in the WHIP ICE-connected handler → this is a browserless
                        // WHIP ingest. Tell RS to publish natively regardless of the
                        // stored streaming_method (which can be stale/misconfigured).
                        robotStreamerService.startForStream(liveStream, { ingest: 'whip' }).catch((err) => {
                            console.warn(`[WHIP] RS start failed for stream ${streamId}:`, err.message);
                        });
                    }
                    try {
                        const restreamManager = require('./restream-manager');
                        restreamManager.resumeForStream(streamId, liveStream.user_id, {
                            protocol: 'webrtc',
                            streamKey: liveStream.managed_stream_key,
                        }).catch((err) => {
                            console.warn(`[WHIP] Restream resume failed for stream ${streamId}:`, err.message);
                        });
                    } catch (err) {
                        console.warn(`[WHIP] Restream resume error for stream ${streamId}:`, err.message);
                    }
                }
            }
        }
    });
}

/**
 * PATCH /whip/:streamId/:resourceId — ICE trickle
 */
async function handleWhipPatch(req, res) {
    const { resourceId } = req.params;
    const session = sessions.get(resourceId);
    if (!session) return sendWhipError(res, 404, 'session_not_found', 'Session not found');

    const payload = req.body;
    let patchCandidates = 0;
    if (typeof payload === 'string' && payload.trim().length > 0) {
        try {
            const parsed = sdpTransform.parse(payload);
            patchCandidates = Array.isArray(parsed.media)
                ? parsed.media.reduce((sum, media) => sum + (Array.isArray(media.candidates) ? media.candidates.length : 0), 0)
                : 0;
        } catch (err) {
            console.warn(`[WHIP] Invalid trickle ICE patch for session ${resourceId}:`, err.message);
        }
    }

    if (patchCandidates > 0) {
        await touchWhipHeartbeat(session.streamId, 'whip_patch');
    }
    logWhipStage('patch', session.streamId, { resourceId, candidates: patchCandidates });
    // Mediasoup handles ICE internally — acknowledge
    res.status(204).end();
}

/**
 * DELETE /whip/:streamId/:resourceId — End WHIP session
 */
async function handleWhipDelete(req, res) {
    const { resourceId } = req.params;
    await cleanupSession(resourceId, { endStreamIfNoActiveSessions: true, reason: 'delete' });
    res.status(200).end();
}

/**
 * OPTIONS /whip/* — CORS/discovery
 */
function handleWhipOptions(req, res) {
    applyWhipCorsHeaders(res.status(204)).end();
}

/**
 * Clean up a WHIP ingestion session.
 */
async function cleanupSession(resourceId, { endStreamIfNoActiveSessions = true, reason = null } = {}) {
    const session = sessions.get(resourceId);
    if (!session) return;

    sessions.delete(resourceId);
    if (session.heartbeatTimer) {
        clearInterval(session.heartbeatTimer);
        session.heartbeatTimer = null;
    }

    try {
        const room = webrtcSFU.rooms?.get(session.roomId);
        if (room) {
            for (const pid of session.producerIds) {
                const entry = room.producers.get(pid);
                if (entry) {
                    const kind = entry.producer.kind;
                    try { entry.producer.close(); } catch {}
                    room.producers.delete(pid);
                    // Explicitly notify broadcast-server so SFU viewers learn the source is gone.
                    // (The 'transportclose' event on the producer would fire only if the transport
                    //  is closed *after* the producer — explicit emit is the reliable path.)
                    webrtcSFU.emit('producer-removed', { roomId: session.roomId, producerId: pid, kind });
                }
            }
            const transportKey = `${session.peerId}-${session.transportId}`;
            const transport = room.transports.get(transportKey);
            if (transport) {
                try { transport.close(); } catch {}
                room.transports.delete(transportKey);
            }
        }
        console.log(`[WHIP] Session ${resourceId} cleaned up (stream ${session.streamId})${reason ? ` reason=${reason}` : ''}`);
    } catch (err) {
        console.error(`[WHIP] Cleanup error for ${resourceId}:`, err.message);
    }

    if (endStreamIfNoActiveSessions && !hasActiveSessionsForStream(session.streamId)) {
        await endWhipStreamForSession(session, reason || 'session_cleanup');
    }
}

/**
 * End the stream a closed WHIP session belonged to, and the agent stream it carried. The caller decided on the
 * sessions it saw; a session of the stream admitted before the end's turn came (an encoder reconnecting right then:
 * its POST still found the stream live) is the replacement, and the stream, its room and the agent stream are left
 * to it. An offer that comes once the end has its turn waits for it (admitWhipSession) and never meets its teardown.
 */
async function endWhipStreamForSession(session, reason) {
    const known = new Set(findSessionsByStreamId(session.streamId).map(({ resourceId }) => resourceId));
    const replaced = () => findSessionsByStreamId(session.streamId).some(({ resourceId }) => !known.has(resourceId));
    if (!await endActiveWhipStream(session.streamId, reason, { replaced })) return;
    // After the lifecycle is let go: ending the agent stream ends its WHIP stream again (a no-op now), which waits
    // for the lifecycle itself.
    // An agent stream lives exactly as long as its one WHIP session: when the desk leaves, the card stays but the
    // state ends (and the worked time and the last frame are what remain).
    if (session.agentManagedStreamId) {
        try {
            const service = require('../agent-streams/service');
            const row = await service.getByManagedStreamId(session.agentManagedStreamId);
            if (row && row.state !== 'ended') await service.end(row, { reason: 'session_ended' });
        } catch (err) { console.warn(`[WHIP] agent stream ${session.agentStreamId} not ended: ${err.message}`); }
    }
}

// ── SFU Viewer Support ───────────────────────────────────────
// Viewer consumption is now handled via mediasoup-client signaling in
// broadcast-server.js. The hand-built SDP approach (buildViewerSdpOffer,
// createSfuViewerOffer, handleSfuViewerAnswer, cleanupSfuViewer) has been
// removed in favor of proper Device/RecvTransport on the viewer client.

// ── Media plane (LIVE_MEDIA_PLANE, docs/media-plane.md) ──────

const PLANE_FIELDS = ['streamId', 'resourceId', 'userId', 'createdAt', 'agentStreamId', 'agentManagedStreamId', 'ticketId'];
/** What a media plane keeps of a session (the transport's appData), for the next Live to carry it on. */
function planeRecord(session) {
    return Object.fromEntries(PLANE_FIELDS.map((k) => [k, session[k] === undefined ? null : session[k]]));
}

/**
 * After Live (re)attaches to a media plane: every WHIP session the plane still carries is a session again, watched
 * as when it was made, its heartbeat going (the stream stays live; the publisher never noticed). A session this
 * process knew that the plane no longer has (the plane itself restarted) is cleaned up, which ends its stream.
 */
async function adoptPlaneSessions(rooms) {
    const carried = new Set();
    for (const [roomId, room] of rooms) {
        for (const transport of room.transports.values()) {
            const record = transport.appData && transport.appData.whip;
            if (!record || !record.resourceId) continue;
            const old = sessions.get(record.resourceId);
            if (old && old.heartbeatTimer) clearInterval(old.heartbeatTimer);
            const session = {
                ...record, roomId, peerId: transport.appData.peerId, transportId: transport.id, heartbeatTimer: null,
                producerIds: [...room.producers].filter(([, e]) => e.transportId === transport.id).map(([id]) => id),
                iceReady: ['connected', 'completed'].includes(transport.iceState),
            };
            sessions.set(record.resourceId, session);
            carried.add(record.resourceId);
            for (const pid of session.producerIds) {
                const { producer } = room.producers.get(pid);
                producer.on('transportclose', () => webrtcSFU.emit('producer-removed', { roomId, producerId: pid, kind: producer.kind }));
            }
            watchWhipTransport(session, transport);
            ensureWhipHeartbeatTimer(session);
            if (transport.iceState === 'disconnected') transport.emit('icestatechange', 'disconnected');   // its 15 s grace
            console.log(`[WHIP] Session ${record.resourceId} carried on by the media plane (stream ${session.streamId}, ICE ${transport.iceState})`);
        }
    }
    for (const [resourceId, session] of [...sessions]) {
        if (!carried.has(resourceId) && !webrtcSFU.onLocal?.(session.roomId)) await cleanupSession(resourceId, { reason: 'media_plane_lost' });
    }
}

/**
 * The media plane died with these rooms: their sessions go as a restart of Live drops them. The stream stays live (its
 * heartbeat gives the publisher time to come back with a new offer, which lands on Live's own worker).
 */
async function dropPlaneSessions(roomIds) {
    for (const [resourceId, session] of [...sessions]) {
        if (roomIds.includes(session.roomId)) await cleanupSession(resourceId, { endStreamIfNoActiveSessions: false, reason: 'media_plane_lost' });
    }
}

/**
 * Check if SFU has producers for a given stream.
 */
function hasSfuProducers(streamId) {
    const roomId = `stream-${streamId}`;
    return webrtcSFU.hasProducers(roomId);
}

module.exports = {
    handleWhipPost,
    handleWhipPatch,
    handleWhipDelete,
    handleAgentWhipPost,
    handleAgentWhipPatch,
    handleAgentWhipDelete,
    handleWhipOptions,
    whipCors,
    applyWhipCorsHeaders,
    WHIP_CORS_HEADERS,
    buildWhipResourceUrl,
    buildWhipResourceUrlOn,
    buildWhipResponseHeaders,
    hasSfuProducers,
    hasActiveSessionsForStream,
    adoptPlaneSessions,
    dropPlaneSessions,
    sessions,
    cleanupSession,
    endSessionsForStream,
    endActiveWhipStream,
    available: !!sdpTransform,
    _extractRtpParameters: extractRtpParameters,
    _extractDtlsParameters: extractDtlsParameters,
    _buildSdpAnswer: buildSdpAnswer,
    _selectDtlsFingerprint: selectDtlsFingerprint,
    _getDtlsSetupAttribute: getDtlsSetupAttribute,
    _sendWhipError: sendWhipError,
    _senderGone: senderGone,
    _whipKeepaliveTick: whipKeepaliveTick,
    _admitWhipSession: admitWhipSession,
    _STREAM_ENDED: STREAM_ENDED,
};
