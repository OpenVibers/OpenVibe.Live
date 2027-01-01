'use strict';
// Where a slot's restreams run (server/openre/where.js, the owner 2027-01-01: "runs on their own PC or server … unlimited
// restream site slots"). Against a stand-in OpenRestream (its stream `where` and GET /api/v1/own-machines, OpenRestream
// #658): off by default and for a slot that is not on OpenRestream; only the slot's owner; 'own' refused until a machine
// of theirs is ready, and while the slot is live; the choice is written on OpenRestream as the owner; OpenRestream's
// refusal to go back above 10 places comes out in plain words. Only where OpenRestream sends the slot's restreams (main's
// LIVE_RESTREAM_BY, server/openre/restream-by.js, or a slot ingested there): while Live's FFmpeg does, nothing is drawn.
const assert = require('assert');
const http = require('http');

const SUBJECT = 'usr_01J0000000000000000000000W';
const OTHER = 'usr_01J0000000000000000000000X';
const defs = {
    std_w1: { id: 'std_w1', ref: 'live:managed_stream:901', owner: SUBJECT, where: 'server' },
    std_w3: { id: 'std_w3', ref: 'live:managed_stream:903', owner: OTHER, where: 'server' },
    std_w4: { id: 'std_w4', ref: 'live:managed_stream:904', owner: SUBJECT, where: 'server' },
};
let machines = [];
let ownOff = false;
let places = { std_w1: 3 };
// Run while OpenRestream is asked for the machines, before it answers (the slot going live meanwhile).
let duringMachines = null;
const calls = [];
const view = (d) => ({ id: d.id, owner: { type: 'user', id: d.owner }, where: d.where, protocols: ['rtmp'], external_refs: [] });

const stub = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
        res.setHeader('Content-Type', 'application/json');
        const send = (status, obj) => { res.statusCode = status; res.end(JSON.stringify(obj)); };
        if (req.url === '/oauth/token') return send(200, { access_token: 'svc-live', token_type: 'Bearer', expires_in: 300 });
        calls.push({ method: req.method, url: req.url, subject: req.headers['x-ov-subject'] || null, body: body ? JSON.parse(body) : null });
        if (req.method === 'GET' && req.url.startsWith('/api/v1/streams?')) {
            const ref = new URL(req.url, 'http://x').searchParams.get('external_ref');
            return send(200, { streams: Object.values(defs).filter((d) => d.ref === ref).map(view) });
        }
        if (req.method === 'GET' && req.url === '/api/v1/own-machines') {
            if (ownOff) return send(404, { code: 'openre.own_machines_off', detail: 'off' });
            if (duringMachines) {
                const run = duringMachines;
                duringMachines = null;
                return Promise.resolve(run()).then(() => send(200, { machines: machines.filter((m) => m.owner === req.headers['x-ov-subject']).map(({ owner, ...m }) => m) }));
            }
            return send(200, { machines: machines.filter((m) => m.owner === req.headers['x-ov-subject']).map(({ owner, ...m }) => m) });
        }
        const m = /^\/api\/v1\/streams\/(std_\w+)$/.exec(req.url);
        if (m && req.method === 'GET' && defs[m[1]]) return send(200, { stream: view(defs[m[1]]) });
        if (m && req.method === 'PATCH') {
            const d = defs[m[1]];
            const patch = JSON.parse(body);
            if (patch.where === 'server' && places[d.id] > 10) return send(409, { code: 'openre.too_many_destinations', detail: `at most 10 places; this stream has ${places[d.id]}` });
            d.where = patch.where;
            return send(200, { stream: view(d) });
        }
        return send(404, { code: 'openre.not_found' });
    });
});

(async () => {
    await new Promise((r) => stub.listen(0, '127.0.0.1', r));
    const url = `http://127.0.0.1:${stub.address().port}`;
    delete process.env.LIVE_OWN_MACHINES;
    delete process.env.LIVE_RESTREAM_BY;
    process.env.OPENRE_URL = url;
    process.env.OV_NETWORK_INTERNAL_URL = url;
    process.env.OV_OAUTH_CLIENT_SECRET = 'live-secret';
    require('../server/openre/openre-client')._reset();

    const db = require('../server/db/database');
    await db.initDb();
    const d = db.getDb();
    await d.prepare("INSERT INTO users (id, username, display_name, password_hash) OVERRIDING SYSTEM VALUE VALUES (801, 'wanda', 'Wanda', 'x'), (802, 'xavi', 'Xavi', 'x')").run();
    await d.prepare(`INSERT INTO linked_accounts (user_id, service, service_user_id, subject_id) VALUES (801, 'network', '81', '${SUBJECT}'), (802, 'network', '82', '${OTHER}')`).run();
    await d.prepare("INSERT INTO managed_streams (id, user_id, title, protocol, stream_key) OVERRIDING SYSTEM VALUE VALUES (901, 801, 'Main', 'rtmp', 'livekey901aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'), (902, 801, 'Not on OpenRestream', 'rtmp', 'livekey902aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'), (903, 801, 'Someone else''s definition', 'rtmp', 'livekey903aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa')").run();
    await d.prepare("INSERT INTO managed_streams (id, user_id, title, protocol, stream_key, ingest_authority, openre_stream_id) OVERRIDING SYSTEM VALUE VALUES (904, 801, 'Ingested on OpenRestream', 'rtmp', 'livekey904aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', 'openre', 'std_w4')").run();

    const where = require('../server/openre/where');
    const refused = async (p, status, code) => {
        await assert.rejects(p, (err) => err instanceof where.WhereError && err.status === status && (code === undefined || err.code === code), `refused ${status} ${code || ''}`);
    };

    // Off by default: no call to OpenRestream, nothing to draw.
    assert.deepStrictEqual(await where.read(801, 901), { available: false });
    assert.strictEqual(calls.length, 0, 'switched off: OpenRestream is not asked');
    await refused(where.set(801, 901, 'own'), 409);

    process.env.LIVE_OWN_MACHINES = 'true';
    // Only the owner of the slot.
    await refused(where.read(802, 901), 403);
    await refused(where.set(802, 901, 'own'), 403);
    // Live's own FFmpeg restreams this person (LIVE_RESTREAM_BY=live, the default): 'own' would change nothing, so the
    // tab is as before and nothing is written, even with a definition of theirs on OpenRestream.
    calls.length = 0;
    assert.deepStrictEqual(await where.read(801, 901), { available: false });
    await refused(where.set(801, 901, 'own'), 409);
    assert.ok(!calls.some((c) => c.url === '/api/v1/own-machines' || c.method === 'PATCH'), 'Live restreams: OpenRestream is not asked');
    // A slot ingested on OpenRestream is restreamed there whatever LIVE_RESTREAM_BY says.
    assert.strictEqual((await where.read(801, 904)).available, true, 'ingested on OpenRestream: the choice applies');
    // The person is on OpenRestream's one feed (the pilot): the choice applies to their Live-ingested slot.
    process.env.LIVE_RESTREAM_BY = 'person';
    await d.prepare("UPDATE users SET restream_by = 'openre' WHERE id = 801").run();
    // A slot not on OpenRestream, or one whose definition is not this person's: nothing changes.
    assert.deepStrictEqual(await where.read(801, 902), { available: false });
    assert.deepStrictEqual(await where.read(801, 903), { available: false });
    // OpenRestream with own machines off: not available either.
    ownOff = true;
    assert.deepStrictEqual(await where.read(801, 901), { available: false });
    ownOff = false;

    // On: OpenVibe's server, no machine yet, and how to get one.
    const first = await where.read(801, 901);
    assert.deepStrictEqual(first, { available: true, where: 'server', machines: [], get_link: where.GET_LINK });
    assert.ok(/openvibe\.link\/install \| sh$/.test(first.get_link.command));
    assert.ok(calls.some((c) => c.url === '/api/v1/own-machines' && c.subject === SUBJECT), 'machines asked as the owner');

    // No machine ready: 'own' is refused, nothing written (the outputs would only wait).
    calls.length = 0;
    await refused(where.set(801, 901, 'own'), 409, 'no_machine');
    await refused(where.set(801, 901, 'everywhere'), 400);
    assert.ok(!calls.some((c) => c.method === 'PATCH'), 'nothing written without a machine');

    // The machine comes (a stopped one does not count) and carries the places.
    machines = [{ id: 'wrk_old', name: 'Old box', state: 'stopped', carries: 0, owner: SUBJECT },
        { id: 'wrk_pc', name: 'Wanda PC', state: 'ready', carries: 0, owner: SUBJECT }, { id: 'wrk_x', name: 'Xavi VPS', state: 'ready', owner: OTHER }];
    const own = await where.set(801, 901, 'own');
    assert.deepStrictEqual(own, { available: true, where: 'own', machines: [{ id: 'wrk_pc', name: 'Wanda PC', carries: 0 }], get_link: where.GET_LINK });
    const patch = calls.find((c) => c.method === 'PATCH');
    assert.deepStrictEqual(patch, { method: 'PATCH', url: '/api/v1/streams/std_w1', subject: SUBJECT, body: { where: 'own' } }, 'written on OpenRestream as the owner');
    assert.strictEqual(defs.std_w1.where, 'own');

    // Going back above 10 places: OpenRestream refuses, in plain words.
    places.std_w1 = 14;
    await refused(where.set(801, 901, 'server'), 409, 'openre.too_many_destinations');
    places.std_w1 = 3;

    // While the slot is live, nothing moves.
    await d.prepare("INSERT INTO streams (user_id, managed_stream_id, title, is_live) VALUES (801, 901, 'on air', 1)").run();
    calls.length = 0;
    await refused(where.set(801, 901, 'server'), 409, 'live');
    assert.ok(!calls.some((c) => c.method === 'PATCH'), 'nothing written while live');
    assert.strictEqual(defs.std_w1.where, 'own');
    await d.prepare('UPDATE streams SET is_live = 0 WHERE managed_stream_id = 901').run();
    // live-during-machines: offline at the first check, live by the time the machines are known. The last check runs
    // with the write under go-live's locks, so it is refused and nothing is written (it used to PATCH while live).
    duringMachines = () => d.prepare("INSERT INTO streams (user_id, managed_stream_id, title, is_live) VALUES (801, 901, 'went live', 1)").run();
    calls.length = 0;
    await refused(where.set(801, 901, 'server'), 409, 'live');
    assert.strictEqual(duringMachines, null, 'the slot went live during the machines lookup');
    assert.ok(calls.some((c) => c.url === '/api/v1/own-machines'), 'machines were asked');
    assert.ok(!calls.some((c) => c.method === 'PATCH'), 'nothing written when the slot went live during the machines lookup');
    assert.strictEqual(defs.std_w1.where, 'own');
    await d.prepare('UPDATE streams SET is_live = 0 WHERE managed_stream_id = 901').run();
    // Offline throughout: written once.
    calls.length = 0;
    assert.strictEqual((await where.set(801, 901, 'server')).where, 'server');
    assert.strictEqual(calls.filter((c) => c.method === 'PATCH').length, 1, 'offline throughout: one write');
    assert.strictEqual(defs.std_w1.where, 'server');

    console.log('restream-where: off by default, owner only, own needs a ready machine of theirs, nothing moves while live, back above 10 refused in plain words');
    stub.close();
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
