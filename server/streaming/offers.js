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

/**
 * Where a browser plays an RTMP stream: Live's FLV proxy (streaming/routes.js GET /rtmp-proxy/:id.flv), which asks the
 * stream-gate.js question of every read of a stream by its number. A named unlisted slot's stream opens there only with
 * the slot's name, so the link carries it: whoever was handed this link already came by the name (or is its streamer).
 */
function flvPath(stream) {
    const name = stream && stream.unlisted ? String(stream.managed_stream_slug || '').trim() : '';
    return `/api/streams/rtmp-proxy/${stream.id}.flv${name ? `?slot=${encodeURIComponent(name)}` : ''}`;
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
        case 'rtmp': return { flvUrl: flvPath(stream) };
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

// 2027-01-01 (#2367 review): a picture to show, not only a stream to hear. A room whose only ready producer is sound
// (a browser that sends its microphone alone, or a camera not connected yet) plays no frame, so the home card offers
// its still, not a Preview that stays pressed over a black picture.
function videoReadyOnLive(sfu, id) {
    if (!sfu || sfu.ready !== true) return false;
    try { return sfu.getProducers(`stream-${id}`).some((p) => p?.kind === 'video' && producerReady(p)); }
    catch { return false; }
}

// The media codecs a stream's ready producers actually carry, in the contract's known names
// (streaming.offer@1 `codecs`), so a player can pick an offer by device support. Retransmission
// and FEC auxiliaries (rtx/red/ulpfec) are not media codecs and are ignored; any other codec we
// cannot name omits the field entirely rather than claiming a partial set. [] means "omit".
const MEDIA_CODECS = new Set(['h264', 'h265', 'vp8', 'vp9', 'av1', 'mpeg1', 'opus', 'aac', 'mp2', 'mp3', 'pcm']);
const AUX_CODECS = new Set(['rtx', 'red', 'ulpfec', 'flexfec-03']);
function selectPlaybackProducers(sfu, roomId, producers) {
    const list = Array.isArray(producers) ? producers : [];
    let curFor = () => null;
    if (typeof sfu?.findProducerByKind === 'function') {
        curFor = (kind) => {
            try { return sfu.findProducerByKind(roomId, kind) || null; }
            catch { return null; }
        };
    }
    return ['video', 'audio'].map((kind) => {
        const cur = curFor(kind);
        return (cur && list.find((p) => p && p.id === cur.id && p.kind === kind)) || list.find((p) => p && p.kind === kind);
    }).filter(Boolean);
}

function producerCodecs(sfu, id) {
    if (typeof sfu?.findProducerByKind !== 'function') return [];
    let producers;
    try { producers = sfu.getProducers(`stream-${id}`); }
    catch { return []; }
    const list = Array.isArray(producers) ? producers : [];
    const live = list.filter(producerReady);
    const selectedTracks = selectPlaybackProducers(sfu, `stream-${id}`, live);
    const out = [];
    // The same selection playback makes (broadcast-server): the current ready producer if it is
    // live, otherwise the first live producer of that kind. Every published kind needs a selected
    // track with media-codec evidence; otherwise omit the field rather than claim a partial set.
    for (const kind of ['video', 'audio']) {
        const present = list.some((p) => p && p.kind === kind);
        if (!present) continue;
        const selected = selectedTracks.find((p) => p.kind === kind);
        if (!selected) return [];
        let evidence = 0;
        for (const mime of selected.codecs || []) {
            const sub = String(mime || '').split('/')[1]?.toLowerCase();
            if (!sub || AUX_CODECS.has(sub)) continue;
            if (!MEDIA_CODECS.has(sub)) return [];
            evidence++;
            if (!out.includes(sub)) out.push(sub);
        }
        if (!evidence) return [];
        if (out.length > 8) return [];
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

module.exports = { endpointFor, flvPath, jsmpegWsUrl, createPlaybackProjection, selectPlaybackProducers, readyOnLive, videoReadyOnLive };
