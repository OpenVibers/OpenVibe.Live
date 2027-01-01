'use strict';
/**
 * OpenVibe.Live — the line to RobotStreamer's video server, checked.
 *
 * The protoo line to RobotStreamer's video server (ProtooPeer in rs-passthrough-relay.js, used by the relay and by
 * rs-signoff.js, and the browser publish proxy in robotstreamer-service.js) carries the account's token (the streamkey,
 * the join). It connected with rejectUnauthorized: false, because av2.robotstreamer.com:4443 sends its certificate
 * without the two that link it to a root Node trusts (measured 12-31: "unable to get local issuer certificate" there
 * only). prepare(url) now runs before every such line and answers the TLS options for its WebSocket:
 *
 *   1. The host must be robotstreamer.com or a name under it. Any other is refused before anything is sent.
 *   2. One handshake checks the chain against Node's roots plus rs-video-chain.js (the missing two)
 *      plus any learned below, and the host's name. Passed: the line checks the same again (rejectUnauthorized).
 *   3. An issuer not found: the certificates above the presented one are fetched, each from the issuer address of the
 *      one below (http only, 16 KB, 5 s, public addresses, 3 at most), kept in memory once they chain to a system
 *      root, and the check runs again. Once per presented certificate.
 *   4. Still an issuer not found, and no fetched certificate showed another root: the line goes on to exactly the
 *      presented certificate (its sha-256 pinned) when it names the host, is in date and is not self-signed, and staff
 *      get one notice (a log line, and GET /api/admin/diagnostics). Anything else is refused: a wrong name, a
 *      self-signed or expired certificate, a chain to another root.
 *
 * Under NODE_ENV=test every line goes to 127.0.0.1 whatever its name, and RS_TLS_TEST_CA (a PEM file) stands in for the
 * system roots: no test ever reaches RobotStreamer.
 */
const tls = require('node:tls');
const http = require('node:http');
const net = require('node:net');
const fs = require('node:fs');
const { X509Certificate } = require('node:crypto');
const { isPublicAddress, safeLookup } = require('openvibe-shared/egress');

const TEST = process.env.NODE_ENV === 'test';
const FETCH = { maxBytes: 16 * 1024, timeoutMs: 5000, hops: 3 };
const PROBE_MS = 10000;
const ISSUER_MISSING = new Set(['UNABLE_TO_GET_ISSUER_CERT_LOCALLY', 'UNABLE_TO_GET_ISSUER_CERT', 'UNABLE_TO_VERIFY_LEAF_SIGNATURE']);

const pems = (text) => String(text).match(/-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/g) || [];
const bundled = require('./rs-video-chain');   // the two av2 leaves out, with their subjects, fingerprints and expiry
const learned = new Map();    // sha-256 → PEM, fetched while this process runs
const outcomes = new Map();   // presented certificate's sha-256 → the promise of its fetch (once each)
const noticed = new Map();    // host:port sha-256 → the staff notice
let context = null, contextKey = null, roots = null, rootsKey = null;

const testLookup = TEST ? (host, opts, cb) => {
    if (typeof opts === 'function') { cb = opts; opts = {}; }
    if (opts && opts.all) cb(null, [{ address: '127.0.0.1', family: 4 }]); else cb(null, '127.0.0.1', 4);
} : undefined;

function systemRoots() {
    if (TEST && process.env.RS_TLS_TEST_CA) return pems(fs.readFileSync(process.env.RS_TLS_TEST_CA, 'utf8'));
    return tls.rootCertificates;
}
function systemX509() {
    const key = TEST ? process.env.RS_TLS_TEST_CA || '' : '';
    if (!roots || rootsKey !== key) { roots = systemRoots().map((p) => new X509Certificate(p)); rootsKey = key; }
    return roots;
}
function secureContext() {
    const key = `${TEST ? process.env.RS_TLS_TEST_CA || '' : ''}|${[...learned.keys()].join(',')}`;
    if (!context || contextKey !== key) {
        context = tls.createSecureContext({ ca: [...systemRoots(), ...bundled, ...learned.values()] });
        contextKey = key;
    }
    return context;
}

function allowedHost(host) {
    const h = String(host || '').toLowerCase().replace(/\.$/, '');
    if (h === 'robotstreamer.com' || h.endsWith('.robotstreamer.com')) return true;
    return TEST && h === '127.0.0.1';
}
const inDate = (x, now = Date.now()) => Date.parse(x.validFrom) <= now && now <= Date.parse(x.validTo);
const refused = (host, why) => Object.assign(new Error(`RobotStreamer's video server ${host} refused: ${why}`), { code: 'RS_TLS_REFUSED' });

/** One handshake, nothing sent: { code } (null when the chain and the name passed) and the presented certificate. */
function probe(host, port) {
    return new Promise((resolve, reject) => {
        const s = tls.connect({ host, port, servername: net.isIP(host) ? undefined : host, secureContext: secureContext(),
            rejectUnauthorized: false, lookup: testLookup, ALPNProtocols: ['http/1.1'] });
        const timer = setTimeout(() => { s.destroy(); reject(new Error(`TLS check of ${host} timed out`)); }, PROBE_MS);
        s.once('secureConnect', () => {
            clearTimeout(timer);
            const peer = s.getPeerCertificate(true);
            const code = s.authorized ? null : String(s.authorizationError);
            s.destroy();
            resolve({ code, peer: peer && peer.raw ? peer : null });
        });
        s.once('error', (err) => { clearTimeout(timer); reject(err); });
    });
}

/** GET a certificate from an issuer address: http only, public addresses only, no redirects, size and time limits. */
function fetchCert(href) {
    return new Promise((resolve, reject) => {
        let u;
        try { u = new URL(href); } catch { return reject(new Error('not an address')); }
        if (u.protocol !== 'http:' || u.username || u.password) return reject(new Error('not a plain http address'));
        const literal = u.hostname.replace(/^\[|\]$/g, '');
        if (net.isIP(literal) && !isPublicAddress(literal) && !(TEST && literal === '127.0.0.1')) return reject(new Error('not a public address'));
        const req = http.get(u, { lookup: safeLookup, timeout: FETCH.timeoutMs, headers: { 'User-Agent': 'OpenVibe.Live', Accept: 'application/pkix-cert' } }, (res) => {
            if (res.statusCode !== 200) { res.resume(); return reject(new Error(`HTTP ${res.statusCode}`)); }
            const chunks = []; let size = 0;
            res.on('data', (c) => {
                size += c.length;
                if (size <= FETCH.maxBytes) return chunks.push(c);
                reject(new Error(`more than ${FETCH.maxBytes} bytes`));
                req.destroy();
            });
            res.on('end', () => resolve(Buffer.concat(chunks)));
            res.on('error', reject);
        });
        const tooLong = () => { reject(new Error('took too long')); req.destroy(); };
        const deadline = setTimeout(tooLong, FETCH.timeoutMs);
        req.on('timeout', tooLong);
        req.on('error', reject);
        req.on('close', () => clearTimeout(deadline));
    });
}

const issuerUrl = (x) => (/CA Issuers - URI:"?([^"\s]+)/.exec(x.infoAccess || '') || [])[1] || null;

/**
 * Walk up from the presented certificate, each one from the issuer address of the one below. { ok } once the last
 * fetched chains to a system root (then all are kept); { refused } when a fetched one does not sign the one below, is
 * out of date, or the walk ends anywhere but a system root; { unavailable } when the presented certificate names no
 * issuer address, or a certificate could not be fetched or read.
 */
async function learn(peer) {
    let below = new X509Certificate(peer.raw);
    const found = [];
    for (let hop = 0; hop < FETCH.hops; hop++) {
        const url = issuerUrl(below);
        // A fetched issuer that leads nowhere is no chain to a system root; only the presented certificate may lack one.
        if (!url) return found.length ? { refused: `${below.subject.replace(/\n/g, ', ')} is not under a system root` } : { unavailable: 'it names no issuer address' };
        let cert;
        try { cert = new X509Certificate(await fetchCert(url)); } catch (err) { return { unavailable: `${url}: ${err.message}` }; }
        if (!cert.ca || !below.checkIssued(cert) || !below.verify(cert.publicKey)) return { refused: `${url} holds no issuer of ${below.subject.replace(/\n/g, ', ')}` };
        if (!inDate(cert)) return { refused: `the issuer from ${url} is not in date` };
        found.push(cert);
        if (systemX509().some((r) => cert.checkIssued(r) && cert.verify(r.publicKey))) {
            if (learned.size > 32) learned.clear();
            for (const c of found) learned.set(c.fingerprint256, c.toString());
            return { ok: true };
        }
        if (cert.checkIssued(cert)) return { refused: `its chain ends at ${cert.subject.replace(/\n/g, ', ')}, not a system root` };
        below = cert;
    }
    return { refused: `no system root within ${FETCH.hops} certificates` };
}
function learnOnce(peer) {
    const fp = peer.fingerprint256;
    if (!outcomes.has(fp)) {
        if (outcomes.size >= 64) outcomes.clear();
        outcomes.set(fp, learn(peer).catch((err) => ({ unavailable: err.message })));
    }
    return outcomes.get(fp);
}

/** Why the presented certificate may not carry the line on its own (null: it may). */
function fault(host, peer) {
    const x = new X509Certificate(peer.raw);
    if (x.checkIssued(x)) return 'its certificate is self-signed';
    if (!inDate(x)) return `its certificate is not in date (${x.validFrom} to ${x.validTo})`;
    const wrong = tls.checkServerIdentity(host, peer);
    return wrong ? `its certificate does not name ${host}` : null;
}

function notice(host, port, peer, code, why) {
    const key = `${host}:${port} ${peer.fingerprint256}`;
    if (noticed.has(key)) return;
    if (noticed.size >= 32) noticed.delete(noticed.keys().next().value);
    const text = `${host}:${port} sends a certificate Live cannot chain to a root (${code}; ${why}). The restream goes on `
        + `to this certificate only: ${String(peer.subject?.CN || '')}, sha-256 ${peer.fingerprint256}, valid to ${peer.valid_to}. `
        + 'Add its issuer to server/integrations/rs-video-chain.js.';
    noticed.set(key, { at: new Date().toISOString(), text });
    console.warn(`[RS TLS] ${text}`);
}

function checkedOptions(host) {
    return { secureContext: secureContext(), rejectUnauthorized: true, servername: net.isIP(host) ? undefined : host, lookup: testLookup };
}
function pinnedOptions(host, fp) {
    return {
        rejectUnauthorized: false, servername: net.isIP(host) ? undefined : host, lookup: testLookup,
        // The line's own handshake must show the very certificate checked above, before its upgrade is answered.
        createConnection: (opts) => {
            const s = tls.connect(opts);
            s.once('secureConnect', () => {
                if (s.getPeerCertificate()?.fingerprint256 !== fp) s.destroy(refused(host, 'it now sends another certificate'));
            });
            return s;
        },
    };
}

/** The TLS options for a WebSocket to `url` (RobotStreamer's video server), or a refusal. */
async function prepare(url) {
    const u = new URL(url);
    const host = u.hostname.replace(/^\[|\]$/g, '');
    if (TEST && u.protocol === 'ws:' && host === '127.0.0.1') return {};
    if (u.protocol !== 'wss:') throw refused(host, `${u.protocol} is not wss:`);
    if (!allowedHost(host)) throw refused(host, 'it is not under robotstreamer.com');
    const port = Number(u.port || 443);
    let r = await probe(host, port);
    if (!r.code) return checkedOptions(host);
    if (!ISSUER_MISSING.has(r.code) || !r.peer) throw refused(host, r.code);
    const got = await learnOnce(r.peer);
    if (got.refused) throw refused(host, got.refused);
    if (got.ok) {
        r = await probe(host, port);
        if (!r.code) return checkedOptions(host);
        if (!ISSUER_MISSING.has(r.code) || !r.peer) throw refused(host, r.code);
    }
    const bad = fault(host, r.peer);
    if (bad) throw refused(host, bad);
    notice(host, port, r.peer, r.code, got.unavailable || 'the fetched issuers did not help');
    return pinnedOptions(host, r.peer.fingerprint256);
}

/** For staff (GET /api/admin/diagnostics): the certificates the line went on to unchecked, at most 32. */
function notices() { return [...noticed.values()]; }

module.exports = { prepare, notices, allowedHost, _internals: { learned, fetchCert, FETCH } };
