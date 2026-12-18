'use strict';
/**
 * How a channel stream can be played (plan-streaming-core-1218 step 3; the owner, 12-18: streaming "highly modular and
 * agnostic of codec or system … reusable shared in a universal way throughout all websites").
 *
 * endpointFor() is the per-protocol endpoint the current player reads (stream-player.js), in one place: it was copied
 * into the channel, streams and stream routes. offersFor() says the same thing as a streaming.offer@1 document
 * (openvibe-contracts 0.475.0) for the shared player (openvibe-shared ov-stream-player.js): best first, each offer a
 * tech, a URL, a latency class, the path that made it, and who may use it.
 *
 * - Channel streams are public, so every offer is public and anonymous.
 * - An offer URL carries no query and no credential (the contract allows neither). The WebRTC tech adds its signaling
 *   parameters (stream_id from the document, role, the viewer's own token) when it connects, as the player does today.
 * - No DVR offer yet: seeking belongs to Media's timeline (the dot's D15), which adds a dvr offer with its seek ranges.
 * - Off https (development) the URLs are http/ws on this machine, which the contract refuses and the shared player
 *   allows on loopback only.
 */

/** OpenRestream's viewer signaling (openre-mirror), the only other WebRTC signaling a stream may name. */
const OPENRE_SIGNAL = /^wss:\/\/[a-z0-9.-]+(:\d+)?\/w\/ses_[0-9A-Z]{26}$/;

/**
 * The endpoint stream-player.js reads for this stream's protocol, or undefined for one it does not know.
 * deps: { key (the stream key, never sent), jsmpegRelay, webrtcEndpoint(streamId) }.
 */
async function endpointFor(stream, { key, jsmpegRelay, webrtcEndpoint }) {
    switch (stream && stream.protocol) {
        case 'jsmpeg': return jsmpegRelay.getChannelInfo(key);
        case 'webrtc': return webrtcEndpoint(stream.id);
        case 'rtmp': return { flvUrl: `/api/streams/rtmp-proxy/${stream.id}.flv` };
        default: return undefined;
    }
}

/** One offer per way the server really runs this stream now (one today; more as ingest gains outputs). */
function offerList(stream, endpoint, base) {
    const secure = base.protocol === 'https:';
    const ws = secure ? 'wss:' : 'ws:';
    const everyone = { audience: 'public', authorization: 'anonymous', delivery: 'direct' };
    switch (stream.protocol) {
        case 'webrtc': {
            const openre = endpoint && OPENRE_SIGNAL.test(String(endpoint.signalingUrl || '')) ? endpoint.signalingUrl : null;
            return [{ tech: 'webrtc', url: openre || `${ws}//${base.host}/ws/broadcast`, latency_class: 'realtime', path: 'passthrough', container: 'rtp', dvr: false, ...everyone }];
        }
        case 'jsmpeg': {
            const port = endpoint && Number(endpoint.videoPort || endpoint.video_port || endpoint.wsPort);
            if (!Number.isInteger(port) || port < 1 || port > 65535) return [];
            // FFmpeg's MPEG-1 video and MP2 audio over the relay's WebSocket, drawn on a canvas: no seeking.
            return [{ tech: 'jsmpeg', url: `${ws}//${base.hostname}:${port}`, latency_class: 'low', path: 'transcode', container: 'mpegts', codecs: ['mpeg1', 'mp2'], dvr: false, ...everyone }];
        }
        case 'rtmp': {
            if (!endpoint || !endpoint.flvUrl) return [];
            // The RTMP proxy's FLV, remuxed to fragmented MP4 in the page (mpegts.js) for Media Source. RTMP carries
            // H.264 and AAC; the mime asks the browser about exactly those.
            return [{ tech: 'mse', url: new URL(endpoint.flvUrl, base).toString(), latency_class: 'low', path: 'remux', container: 'flv', mime: 'video/mp4; codecs="avc1.42E01E,mp4a.40.2"', codecs: ['h264', 'aac'], ...everyone }];
        }
        default: return [];
    }
}

/** The streaming.offer@1 document for a live channel stream. */
function offersFor(stream, endpoint, { baseUrl }) {
    const base = new URL(baseUrl);
    return { stream_id: String(stream.id), live: true, audience: 'public', offers: offerList(stream, endpoint, base) };
}

module.exports = { endpointFor, offersFor };
