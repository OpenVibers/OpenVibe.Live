'use strict';

/**
 * Public discovery for the ordinary Live viewer/ingest surfaces, not a per-stream offer or an access grant.
 * Do not add technologies merely because another service, an agent route, or a legacy viewer can use them.
 */
const { isIP } = require('node:net');
const PATH = '/api/v1/streaming/capabilities';
const REF = 'streaming.capabilities@1';
const OPTIONS_HEADERS = new Set(['accept', 'content-type']);

function publicHostname(host) {
    return typeof host === 'string' && !isIP(host) && host.length <= 253 &&
        !/\.(?:localhost|local|internal)$/i.test(host) &&
        host.split('.').length > 1 &&
        host.split('.').every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(label));
}

/** An approved config origin, not a user-derived Host header or a credential-bearing endpoint. */
function publicHttpsOrigin(value) {
    if (typeof value !== 'string' || value.trim() !== value || !/^https:\/\//i.test(value) || /[?#\\]/.test(value)) return null;
    try {
        const u = new URL(value);
        return u.protocol === 'https:' && publicHostname(u.hostname) && !u.username && !u.password &&
            u.pathname === '/' && u.port !== '0' ? u.origin : null;
    } catch { return null; }
}

function publicRtmpUrl(rtmp) {
    if (!rtmp || !Number.isInteger(rtmp.port) || rtmp.port < 1 || rtmp.port > 65535) return null;
    const m = /^([a-z0-9.-]+)(?::(\d{1,5}))?$/i.exec(String(rtmp.host || ''));
    if (!m || m[0] !== rtmp.host || !publicHostname(m[1])) return null;
    const port = m[2] === undefined ? rtmp.port : Number(m[2]);
    if (port < 1 || port > 65535) return null;
    return `rtmp://${m[1].toLowerCase()}${port === 1935 ? '' : ':' + port}/live`;
}

/** These are advertised router capabilities, not claims about the codecs of any active ingest session. */
function routerCodecs(config) {
    const rows = config.mediasoup?.mediaCodecs;
    const names = (Array.isArray(rows) ? rows : []).map(c => /^\w+\/([a-z0-9][a-z0-9.+-]{0,31})$/i.exec(c?.mimeType || '')?.[1]?.toLowerCase()).filter(Boolean);
    const codecs = [...new Set(names)].slice(0, 16);
    return codecs.length ? { codecs } : {};
}

function capabilities(config, runtime) {
    const ingest = [], egress = [];
    const origin = publicHttpsOrigin(config.baseUrl);
    const rtc = routerCodecs(config);
    if (origin && runtime.sfu === true && runtime.broadcast === true) {
        ingest.push({ kind: 'webrtc', url: origin.replace(/^https:/, 'wss:') + '/ws/broadcast', ...rtc, enabled: true });
        egress.push({ tech: 'webrtc', ...rtc, latency_class: 'realtime', enabled: true });
    }
    // This switch advertises the designated public ingest origin. It does not disable the legacy same-site route.
    const whipOrigin = config.whip?.enabled === true && publicHttpsOrigin(config.whip.publicUrl);
    if (whipOrigin && runtime.sfu === true && runtime.whip === true) {
        ingest.push({ kind: 'whip', url: whipOrigin + '/whip', ...rtc, enabled: true });
    }
    // A local listener plus an explicit safe configured address, not a claim about reachability outside this edge.
    const rtmp = origin && publicRtmpUrl(config.rtmp);
    if (rtmp && runtime.rtmp === true) ingest.push({ kind: 'rtmp', url: rtmp, enabled: true });
    return { service: 'live', ingest, egress, transcode: { allowed: false, targets: [] } };
}

function offerRegistry(contracts) {
    try {
        const entry = contracts.resolve(REF);
        return entry.id === 'streaming.capabilities' && /^1\./.test(entry.version) &&
            typeof contracts.validate === 'function' ? contracts : null;
    } catch { return null; }
}

function addPublicHeaders(res) {
    res.set('Access-Control-Allow-Origin', '*');
    res.set('Cross-Origin-Resource-Policy', 'cross-origin');
}

/** Mount only these methods on the canonical resource, before credentialed CORS and after the WHIP host redirect. */
function mountPublicCapabilities(app, { config, readRuntime, contracts }) {
    const registry = offerRegistry(contracts);
    const exact = (req, res, next, run) => req.path === PATH ? run() : next();
    function get(req, res, next) {
        return exact(req, res, next, () => {
            addPublicHeaders(res);
            const unavailable = () => res.set('Cache-Control', 'no-store').status(503).json({ error: 'Streaming capabilities unavailable' });
            try {
                if (!registry) return unavailable();
                const runtime = readRuntime();
                if (!runtime || runtime.drill === true) return unavailable();
                const doc = capabilities(config, runtime);
                if (registry.validate(REF, doc).valid !== true) return unavailable();
                return res.set('Cache-Control', 'public, max-age=60, must-revalidate').json(doc);
            } catch { return unavailable(); }
        });
    }
    app.route(PATH).head(get).get(get).options((req, res, next) => exact(req, res, next, () => {
        res.set('Cache-Control', 'no-store');
        const method = req.get('Access-Control-Request-Method');
        const headers = String(req.get('Access-Control-Request-Headers') || '').toLowerCase().split(',').map(x => x.trim()).filter(Boolean);
        if ((method && method !== 'GET' && method !== 'HEAD') || headers.some(h => !OPTIONS_HEADERS.has(h))) {
            return res.status(403).end();
        }
        addPublicHeaders(res);
        return res.set('Access-Control-Allow-Methods', 'GET, HEAD, OPTIONS')
            .set('Access-Control-Allow-Headers', 'Accept, Content-Type').status(204).end();
    }));
}

module.exports = { capabilities, mountPublicCapabilities };
