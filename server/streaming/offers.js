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

/** The existing viewer endpoint. The stream key is internal to the relay lookup, never part of the result. */
async function endpointFor(stream, { key, jsmpegRelay, webrtcEndpoint }) {
    switch (stream && stream.protocol) {
        case 'jsmpeg': return jsmpegRelay.getChannelInfo(key);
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

function producerReady(p) {
    return !!p && (p.kind === 'video' || p.kind === 'audio') && !p.paused &&
        p.dtlsState === 'connected' && (p.iceState === 'connected' || p.iceState === 'completed');
}

function readyOnLive(sfu, id) {
    if (!sfu || sfu.ready !== true) return false;
    try { return sfu.getProducers(`stream-${id}`).some(producerReady); }
    catch { return false; }
}

// The media codecs a stream's ready producers actually carry, in the contract's known names
// (streaming.offer@1 `codecs`), so a player can pick an offer by device support. Retransmission
// and FEC auxiliaries (rtx/red/ulpfec) are not media codecs and are ignored; any other codec we
// cannot name omits the field entirely rather than claiming a partial set. [] means "omit".
const MEDIA_CODECS = new Set(['h264', 'h265', 'vp8', 'vp9', 'av1', 'mpeg1', 'opus', 'aac', 'mp2', 'mp3', 'pcm']);
const AUX_CODECS = new Set(['rtx', 'red', 'ulpfec', 'flexfec-03']);
function producerCodecs(sfu, id) {
    let producers;
    try { producers = sfu.getProducers(`stream-${id}`); }
    catch { return []; }
    const out = [];
    for (const p of producers || []) {
        if (!producerReady(p)) continue;
        for (const c of p.rtpParameters?.codecs || []) {
            const sub = String(c?.mimeType || '').split('/')[1]?.toLowerCase();
            if (!sub || AUX_CODECS.has(sub)) continue;
            if (!MEDIA_CODECS.has(sub)) return [];
            if (!out.includes(sub)) out.push(sub);
            if (out.length >= 8) return out;
        }
    }
    return out;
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
            const codecs = producerCodecs(sfu, Number(id));
            const offer = {
                stream_id: String(id),
                live: true,
                audience: 'public',
                offers: [{
                    tech: 'webrtc', url, latency_class: 'realtime', path: 'passthrough', container: 'rtp',
                    ...(codecs.length ? { codecs } : {}),
                    dvr: false, audience: 'public', authorization: 'anonymous', delivery: 'direct',
                }],
            };
            try {
                if (registry.validate(OFFER_REF, offer).valid === true) stream.playback = offer;
            } catch { /* no schema or invalid result: retain only the existing endpoint */ }
        }
    };
}

module.exports = { endpointFor, createPlaybackProjection };
