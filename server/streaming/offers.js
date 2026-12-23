'use strict';
/**
 * Viewer playback discovery (Streaming Core step 3). Preserve endpointFor() for the existing viewer, and add a
 * contract-valid offer only for a confirmed public, ordinary stream with media on Live's own SFU. This is not a
 * playback grant. The socket's viewer policy remains authoritative.
 *
 * The old endpoint still handles RTMP, JSMPEG and OpenRestream. We do not advertise guessed FLV decoder config,
 * split JSMPEG track availability or an alternative local room for a mirrored stream. DVR is separate (D15).
 */
const OFFER_REF = 'streaming.offer@1';
const MAX_OFFER_STREAMS = 64;

/**
 * Where a browser opens the JSMPEG relay: JSMPEG_PUBLIC_URL's host with the channel's picture port. The page's own host
 * is wrong wherever the site sits behind a CDN, which passes 443 and drops the relay's ports.
 */
function jsmpegWsUrl(publicUrl, port) {
    try {
        const url = new URL(publicUrl);
        if (!/^https?:$/.test(url.protocol) || !Number.isInteger(Number(port)) || Number(port) <= 0) return null;
        return `${url.protocol === 'https:' ? 'wss' : 'ws'}://${url.hostname}:${Number(port)}`;
    } catch { return null; }
}

/** The existing viewer endpoint. The stream key is internal to the relay lookup, never part of the result. */
async function endpointFor(stream, { key, jsmpegRelay, webrtcEndpoint, jsmpegPublicUrl }) {
    switch (stream && stream.protocol) {
        case 'jsmpeg': {
            const info = jsmpegRelay.getChannelInfo(key);
            const wsUrl = info && jsmpegWsUrl(jsmpegPublicUrl, info.videoPort);
            return wsUrl ? { ...info, wsUrl } : info;
        }
        case 'webrtc': return webrtcEndpoint(stream.id);
        case 'rtmp': return { flvUrl: `/api/streams/rtmp-proxy/${stream.id}.flv` };
        default: return undefined;
    }
}

/** Only the configured Live HTTPS origin may supply these descriptors, never an upstream or request-supplied host. */
function signalingAt(baseUrl) {
    try {
        const base = new URL(baseUrl);
        if (base.protocol !== 'https:' || base.username || base.password ||
            base.pathname !== '/' || base.search || base.hash) return null;
        return `wss://${base.host}/ws/broadcast`;
    } catch { return null; }
}

function offerRegistry(contracts) {
    try {
        const entry = contracts.resolve(OFFER_REF);
        return entry.id === 'streaming.offer' && /^1\./.test(entry.version)
            && typeof contracts.validate === 'function' ? contracts : null;
    } catch { return null; }
}

function readyOnLive(sfu, id) {
    if (!sfu || sfu.ready !== true) return false;
    try {
        return sfu.getProducers(`stream-${id}`).some(p => (p.kind === 'video' || p.kind === 'audio') && !p.paused &&
            p.dtlsState === 'connected' && (p.iceState === 'connected' || p.iceState === 'completed'));
    } catch { return false; }
}

/** One bounded authority read per response. With the old Contracts pin (or missing evidence), omit the field. */
function createPlaybackProjection({ db, sfu, contracts }) {
    const registry = offerRegistry(contracts);
    return async function attachPlaybackOffers(streams, { baseUrl }) {
        if (!registry || !sfu || sfu.ready !== true) return;
        const url = signalingAt(baseUrl);
        if (!url) return;
        const candidates = new Map();
        for (const stream of streams) {
            const id = Number(stream.id);
            if (Number(stream.is_live) !== 1 || stream.protocol !== 'webrtc' || !stream.media_seen_at ||
                stream.endpoint?.signalingUrl || !Number.isSafeInteger(id) || id <= 0 || !readyOnLive(sfu, id)) continue;
            candidates.set(id, stream);
            if (candidates.size >= MAX_OFFER_STREAMS) break;
        }
        if (!candidates.size) return;
        let allowed;
        try { allowed = await db.getPublicLocalPlaybackStreamIds([...candidates.keys()]); }
        catch { return; } // unknown access or authority, so the legacy response is unchanged
        if (!Array.isArray(allowed)) return;
        for (const id of allowed) {
            const stream = candidates.get(Number(id));
            if (!stream || !readyOnLive(sfu, Number(id))) continue; // the producer can disappear during the DB read
            const offer = {
                stream_id: String(id),
                live: true,
                audience: 'public',
                offers: [{
                    tech: 'webrtc', url, latency_class: 'realtime', path: 'passthrough', container: 'rtp',
                    dvr: false, audience: 'public', authorization: 'anonymous', delivery: 'direct',
                }],
            };
            try {
                if (registry.validate(OFFER_REF, offer).valid === true) stream.playback = offer;
            } catch { /* no schema or invalid result: retain only the existing endpoint */ }
        }
    };
}

module.exports = { endpointFor, jsmpegWsUrl, createPlaybackProjection };
