'use strict';
/**
 * GET /api/v1/streaming/capabilities: what this Live server accepts and serves, as streaming.capabilities@1
 * (openvibe-contracts 0.475.0; plan-streaming-core-1218 step 8). Pages, agents and the SDK read it instead of guessing
 * which ingest methods exist and which playback techs a stream can come back as.
 *
 * Built from what this server really runs, not a hand list:
 * - ingest: the browser's Go live (mediasoup signaling), WHIP when it is switched on, RTMP at the public ingest host,
 *   JSMPEG from ffmpeg. Codecs are mediasoup's router codecs for the WebRTC kinds.
 * - egress: the techs server/streaming/offers.js can offer (webrtc, mse for RTMP's FLV, jsmpeg).
 * - transcode: none. Live passes WebRTC through and remuxes RTMP; the MPEG-1 of a JSMPEG stream is the broadcaster's
 *   own ffmpeg's.
 * A URL is listed only where the contract can describe it (https, wss, rtmp…): JSMPEG ingest is a plain HTTP push to
 * the relay, and development's http URLs are left out.
 * Public and the same for everyone: no keys, no per-person data. Cached a minute.
 */
const DESCRIBABLE = /^(?:https|wss|rtmp|rtmps|srt|rtsp|rtsps):\/\//;

function url(u) {
    return typeof u === 'string' && DESCRIBABLE.test(u) ? u : undefined;
}

/** The codecs mediasoup's router takes, in contract names (opus, vp8, h264…). */
function routerCodecs(config) {
    const list = (config.mediasoup && config.mediasoup.mediaCodecs) || [];
    const names = list.map((c) => String(c.mimeType || '').split('/')[1]).filter(Boolean).map((n) => n.toLowerCase());
    return [...new Set(names)];
}

function capabilities(config) {
    const base = new URL(config.baseUrl);
    const ws = base.protocol === 'https:' ? 'wss:' : 'ws:';
    const rtc = routerCodecs(config);
    const rtmpHost = (config.rtmp && config.rtmp.host) || base.hostname;
    const rtmpPort = config.rtmp && config.rtmp.port && config.rtmp.port !== 1935 ? `:${config.rtmp.port}` : '';
    const whipBase = String((config.whip && config.whip.publicUrl) || config.baseUrl).replace(/\/+$/, '');
    const entry = (o) => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined));
    return {
        service: 'live',
        ingest: [
            entry({ kind: 'webrtc', codecs: rtc, url: url(`${ws}//${base.host}/ws/broadcast`), enabled: true }),
            entry({ kind: 'whip', codecs: rtc, url: url(`${whipBase}/whip`), enabled: !!(config.whip && config.whip.enabled) }),
            entry({ kind: 'rtmp', codecs: ['h264', 'aac'], url: url(`rtmp://${rtmpHost}${rtmpPort}/live`), enabled: true }),
            entry({ kind: 'jsmpeg', codecs: ['mpeg1', 'mp2'], enabled: true }),
        ],
        egress: [
            { tech: 'webrtc', codecs: rtc, latency_class: 'realtime', enabled: true },
            { tech: 'mse', codecs: ['h264', 'aac'], latency_class: 'low', enabled: true },
            { tech: 'jsmpeg', codecs: ['mpeg1', 'mp2'], latency_class: 'low', enabled: true },
        ],
        transcode: { allowed: false, targets: [] },
    };
}

function route(req, res) {
    const config = require('../config');
    res.set('Cache-Control', 'public, max-age=60');
    res.set('Access-Control-Allow-Origin', '*');
    res.json(capabilities(config));
}

module.exports = { capabilities, route };
