'use strict';
/**
 * The line to RobotStreamer's video server is checked (server/integrations/rs-tls.js). A made-up chain on 127.0.0.1:
 * root A is the test's only system root (RS_TLS_TEST_CA), root B is another. Every server answers for
 * av2.robotstreamer.com (rs-tls sends every name to 127.0.0.1 under NODE_ENV=test); the issuer addresses are one local
 * HTTP server that counts what it is asked for. Nothing leaves the machine.
 */
process.env.NODE_ENV = 'test';
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const https = require('node:https');
const { spawnSync } = require('node:child_process');
const WebSocket = require('ws');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rs-tls-'));
const NAME = 'av2.robotstreamer.com';

function openssl(args) {
    const r = spawnSync('openssl', args, { cwd: dir, encoding: 'utf8' });
    if (r.status !== 0) throw new Error(`openssl ${args[0]}: ${r.stderr}`);
}
/** A key and a certificate `name`: self-signed when no issuer, else signed by it; ca, san, aia (an issuer path), dates. */
function cert(name, { issuer = null, ca = false, san = null, aia = null, expired = false } = {}) {
    const ext = [ca ? 'basicConstraints=critical,CA:TRUE' : 'basicConstraints=CA:FALSE',
        ca ? 'keyUsage=critical,keyCertSign,cRLSign' : 'keyUsage=critical,digitalSignature,keyEncipherment',
        'subjectKeyIdentifier=hash', issuer ? 'authorityKeyIdentifier=keyid' : null,
        san ? `subjectAltName=${san}` : null, aia ? `authorityInfoAccess=caIssuers;URI:${issuerBase}/${aia}` : null].filter(Boolean);
    fs.writeFileSync(path.join(dir, `${name}.ext`), `[e]\n${ext.join('\n')}\n`);
    openssl(['req', '-new', '-newkey', 'rsa:2048', '-nodes', '-keyout', `${name}.key`, '-out', `${name}.csr`, '-subj', `/CN=${name}`]);
    if (expired) {
        // openssl 3.0's x509 cannot set dates in the past: its ca can.
        fs.writeFileSync(path.join(dir, 'ca.cnf'), '[ca]\ndefault_ca=d\n[d]\ndatabase=index.txt\nnew_certs_dir=.\nserial=serial\n'
            + 'default_md=sha256\npolicy=p\nunique_subject=no\n[p]\ncommonName=supplied\n');
        fs.writeFileSync(path.join(dir, 'index.txt'), '');
        fs.writeFileSync(path.join(dir, 'serial'), '1000\n');
        openssl(['ca', '-batch', '-notext', '-config', 'ca.cnf', '-cert', `${issuer}.pem`, '-keyfile', `${issuer}.key`, '-in', `${name}.csr`,
            '-out', `${name}.pem`, '-startdate', '20200101000000Z', '-enddate', '20200201000000Z', '-extfile', `${name}.ext`, '-extensions', 'e']);
    } else {
        const sign = issuer ? ['-CA', `${issuer}.pem`, '-CAkey', `${issuer}.key`, '-CAcreateserial'] : ['-signkey', `${name}.key`];
        openssl(['x509', '-req', '-in', `${name}.csr`, '-out', `${name}.pem`, '-days', '2', '-sha256', ...sign, '-extfile', `${name}.ext`, '-extensions', 'e']);
    }
    openssl(['x509', '-in', `${name}.pem`, '-outform', 'der', '-out', `${name}.der`]);
    return name;
}
const pem = (...names) => names.map((n) => fs.readFileSync(path.join(dir, `${n}.pem`), 'utf8')).join('');

let issuerBase = '';
const asked = {};
const issuers = http.createServer((req, res) => {
    asked[req.url] = (asked[req.url] || 0) + 1;
    if (req.url === '/big') return res.end(Buffer.alloc(20 * 1024, 1));
    if (req.url === '/moved') { res.writeHead(302, { Location: '/ia.der' }); return res.end(); }
    if (req.url === '/slow') return;   // never answers
    if (req.url === '/trickle') { res.write('0'); return; }   // starts, then never ends
    const file = path.join(dir, path.basename(req.url));
    if (!req.url.endsWith('.der') || !fs.existsSync(file)) { res.statusCode = 404; return res.end(); }
    res.setHeader('Content-Type', 'application/pkix-cert');
    res.end(fs.readFileSync(file));
});

const servers = [];
let handshakes = 0;
const frames = [];
/** A TLS + WebSocket server presenting `chain` (leaf first) with the leaf's key: its wss:// URL for av2.robotstreamer.com. */
async function serve(leaf, chain) {
    const s = https.createServer({ key: fs.readFileSync(path.join(dir, `${leaf}.key`)), cert: chain });
    s.on('secureConnection', () => { handshakes++; });
    new WebSocket.Server({ server: s, handleProtocols: (p) => (p.has('protoo') ? 'protoo' : false) })
        .on('connection', (ws) => ws.on('message', (m) => frames.push(String(m))));
    await new Promise((r) => s.listen(0, '127.0.0.1', r));
    servers.push(s);
    return `wss://${NAME}:${s.address().port}/`;
}
const opens = (url, opts) => new Promise((resolve, reject) => {
    const ws = new WebSocket(url, ['protoo'], { ...opts, handshakeTimeout: 5000 });
    ws.on('open', () => { ws.close(); resolve(); });
    ws.on('error', reject);
});

(async () => {
    await new Promise((r) => issuers.listen(0, '127.0.0.1', r));
    issuerBase = `http://127.0.0.1:${issuers.address().port}`;

    cert('rootA', { ca: true });
    cert('ia', { issuer: 'rootA', ca: true });
    cert('ib', { issuer: 'ia', ca: true, aia: 'ia.der' });       // two below the root, as YR2 under Root YR
    cert('ik', { issuer: 'rootA', ca: true });
    fs.rmSync(path.join(dir, 'ik.der'));                          // its issuer address answers 404
    cert('rootB', { ca: true });
    cert('jb', { issuer: 'rootB', ca: true, aia: 'rootB.der' });
    cert('jc', { issuer: 'rootB', ca: true });                    // names no issuer address
    const san = `DNS:*.robotstreamer.com,DNS:robotstreamer.com`;
    cert('good', { issuer: 'ia', san, aia: 'ia.der' });
    cert('deep', { issuer: 'ib', san, aia: 'ib.der' });
    cert('wrongname', { issuer: 'ia', san: 'DNS:evil.example.com', aia: 'ia.der' });
    cert('selfsigned', { san });
    cert('expired', { issuer: 'ia', san, aia: 'ia.der', expired: true });
    cert('expiredlost', { issuer: 'ik', san, aia: 'ik.der', expired: true });
    cert('other', { issuer: 'jb', san, aia: 'jb.der' });
    cert('other2', { issuer: 'jc', san, aia: 'jc.der' });
    cert('lost', { issuer: 'ik', san, aia: 'ik.der' });
    process.env.RS_TLS_TEST_CA = path.join(dir, 'rootA.pem');

    const warned = [];
    const warn = console.warn;
    console.warn = (...a) => { warned.push(a.join(' ')); };
    const rsTls = require('../server/integrations/rs-tls');
    const { ProtooPeer } = require('../server/integrations/rs-passthrough-relay')._internals;

    // The two av2 leaves out: YR2 under Root YR, Root YR under ISRG Root X1, one of Node's own roots.
    const { X509Certificate } = require('node:crypto');
    const [yr2, yr] = require('../server/integrations/rs-video-chain').map((p) => new X509Certificate(p));
    assert.ok(yr2.checkIssued(yr) && yr2.verify(yr.publicKey), 'YR2 is signed by Root YR');
    assert.ok(require('node:tls').rootCertificates.map((p) => new X509Certificate(p)).some((r) => yr.checkIssued(r) && yr.verify(r.publicKey)), 'Root YR chains to a Node root');
    assert.ok(Date.parse(yr2.validTo) > Date.now() && Date.parse(yr.validTo) > Date.now(), 'both in date');
    console.log('ok: the bundled pair chains to a Node root');

    // A token line never goes outside robotstreamer.com, nor without TLS: refused before any handshake.
    const goodUrl = await serve('good', pem('good'));
    const port = new URL(goodUrl).port;
    for (const url of [`wss://evil.example.com:${port}/`, `wss://robotstreamer.com.evil.example:${port}/`, `wss://127.0.0.2:${port}/`, `ws://${NAME}:${port}/`]) {
        await assert.rejects(rsTls.prepare(url), /refused/, url);
        await assert.rejects(new ProtooPeer(url, '7', null, 'tok-secret').connect(), /refused/, url);
    }
    assert.strictEqual(handshakes, 0, 'no handshake with a host outside robotstreamer.com');
    console.log('ok: only hosts under robotstreamer.com, only wss');

    // Missing intermediate: fetched once from the leaf's own issuer address, kept, and the line is checked.
    const opts = await rsTls.prepare(goodUrl);
    assert.strictEqual(opts.rejectUnauthorized, true);
    assert.strictEqual(opts.servername, NAME);
    assert.strictEqual(asked['/ia.der'], 1);
    await opens(goodUrl, opts);
    await rsTls.prepare(goodUrl);
    assert.strictEqual(asked['/ia.der'], 1, 'kept in memory, not fetched again');
    console.log('ok: a missing intermediate is found, kept and checked');

    // Two missing (as av2's YR2 and Root YR): each fetched from the issuer address of the one below.
    rsTls._internals.learned.clear();
    const deepUrl = await serve('deep', pem('deep'));
    assert.strictEqual((await rsTls.prepare(deepUrl)).rejectUnauthorized, true);
    assert.deepStrictEqual([asked['/ib.der'], asked['/ia.der']], [1, 2]);
    console.log('ok: two missing certificates are found');

    // Refused: a wrong name, self-signed, expired (chain complete or not), another root (presented or fetched).
    const refusals = [
        ['wrong name', await serve('wrongname', pem('wrongname', 'ia')), /ERR_TLS_CERT_ALTNAME_INVALID/],
        ['wrong name, issuer missing', await serve('wrongname', pem('wrongname')), /ERR_TLS_CERT_ALTNAME_INVALID/],
        ['self-signed', await serve('selfsigned', pem('selfsigned')), /SELF_SIGNED/],
        ['expired', await serve('expired', pem('expired', 'ia')), /CERT_HAS_EXPIRED/],
        ['expired, issuer not to be had', await serve('expiredlost', pem('expiredlost')), /CERT_HAS_EXPIRED/],
        ['another root, presented', await serve('other', pem('other', 'jb', 'rootB')), /SELF_SIGNED_CERT_IN_CHAIN/],
        ['another root, fetched', await serve('other', pem('other')), /not a system root/],
        ['another root, fetched, its issuer unnamed', await serve('other2', pem('other2')), /is not under a system root/],
    ];
    for (const [what, url, why] of refusals) await assert.rejects(rsTls.prepare(url), (err) => { assert.match(err.message, why, what); return true; }, what);
    const learnedNow = [...rsTls._internals.learned.values()].join('');
    for (const n of ['jb', 'jc', 'rootB']) assert.ok(!learnedNow.includes(pem(n).trim().split('\n')[1]), `${n} is not kept`);
    assert.strictEqual(warned.filter((l) => l.startsWith('[RS TLS]')).length, 0, 'a refusal is no notice');
    console.log('ok: wrong name, self-signed, expired and another root are refused');

    // The token never reaches a server that fails the check.
    frames.length = 0;
    await assert.rejects(new ProtooPeer(refusals[2][1], '7', null, 'tok-secret').connect(), /SELF_SIGNED/);
    assert.strictEqual(frames.length, 0);
    // A close while the check runs: the line never opens.
    const early = new ProtooPeer(goodUrl, '7', null, 'tok-secret');
    const opening = early.connect();
    await early.close();
    await assert.rejects(opening, /closed during its check/);
    assert.strictEqual(early.ws, null);
    console.log('ok: ProtooPeer refuses an unchecked server before anything is sent, and a close during the check holds');

    // The issuer cannot be had: the line goes on to exactly this certificate (right name, in date), one staff notice.
    const lostUrl = await serve('lost', pem('lost'));
    const pinned = await rsTls.prepare(lostUrl);
    await rsTls.prepare(lostUrl);
    assert.strictEqual(asked['/ik.der'], 1, 'fetched once');
    const notes = warned.filter((l) => l.startsWith('[RS TLS]'));
    assert.strictEqual(notes.length, 1, 'staff get one notice');
    assert.match(notes[0], /av2\.robotstreamer\.com:\d+ sends a certificate Live cannot chain/);
    assert.strictEqual(rsTls.notices().length, 1);
    await opens(lostUrl, pinned);
    await assert.rejects(opens(goodUrl, pinned), /another certificate/);   // a server with another certificate
    console.log('ok: an issuer not to be had: pinned to the presented certificate, one notice');

    // The fetch: http only, public addresses only, no redirects, a size and a time limit.
    const { fetchCert, FETCH } = rsTls._internals;
    await assert.rejects(fetchCert(`https://127.0.0.1:${issuers.address().port}/ia.der`), /plain http/);
    await assert.rejects(fetchCert('http://10.1.2.3/ia.der'), /public/);
    await assert.rejects(fetchCert(`${issuerBase}/moved`), /HTTP 302/);
    await assert.rejects(fetchCert(`${issuerBase}/big`), /more than 16384 bytes/);
    FETCH.timeoutMs = 200;
    await assert.rejects(fetchCert(`${issuerBase}/slow`), /took too long/);
    await assert.rejects(fetchCert(`${issuerBase}/trickle`), /took too long/);
    console.log('ok: the fetch has its limits');

    console.warn = warn;
    for (const s of servers) { s.closeAllConnections?.(); s.close(); }
    issuers.closeAllConnections?.(); issuers.close();
    fs.rmSync(dir, { recursive: true, force: true });
    console.log('rs-tls: all passed');
    process.exit(0);
})().catch((err) => { console.error(err); fs.rmSync(dir, { recursive: true, force: true }); process.exit(1); });
