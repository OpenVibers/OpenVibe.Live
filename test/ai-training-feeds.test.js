'use strict';
// A channel owner's "Use my public posts for AI training" switch (OpenVibe.Network) on Live's feeds (server/seo/feeds.js):
// /@name/feed.xml|.atom and its sections, and the open feeds /feed.xml, /vods/, /clips/, /pastes/. Network is stubbed at
// fetch and the event delivered signed to POST /internal/network-events, as test/ai-training-pages.test.js does.
//   - owner off: their channel feed says ai-train=no and noai, noimageai, empty or not; an open feed with them in it too;
//   - everyone on: the feed is the one Live sends with the switch off here (no Content-Signal, no noai);
//   - a clip is the streamer's and the clipper's: either one off makes the feed say no;
//   - nobody known yet, Network down, no Network account, a subject lookup that failed: no;
//   - an "off" that comes in while the lists load counts; a feed that turned to no never gets a 304 for its yes copy;
//   - with LIVE_AI_TRAINING_SIGNALS off nothing is asked and nothing changes; every feed keeps every item.
//   node test/ai-training-feeds.test.js
const assert = require('assert');
const http = require('http');

process.env.NODE_ENV = 'test';
process.env.LIVE_EVENTS_SECRET = 's'.repeat(40);
process.env.OV_OAUTH_CLIENT_SECRET = 'c'.repeat(40);
process.env.OV_NETWORK_INTERNAL_URL = 'http://network.test';
const quiet = console.log;
console.log = (...a) => { if (!/^\[/.test(String(a[0]))) quiet(...a); };
console.warn = () => {};
console.error = () => {};

const { ids } = require('openvibe-contracts');
const { signDeliveryHeaders } = require('openvibe-sdk/events');
const db = require('../server/db/database');

const OFF = ids.newId('user'), ON = ids.newId('user'), DOWN = ids.newId('user');

// ── OpenVibe.Network stand-in: the token endpoint and POST /internal/ai-training/check ──
const network = { down: false, answers: { [OFF]: [false, 1], [ON]: [true, 1] }, asked: [] };
const realFetch = globalThis.fetch;
globalThis.fetch = async (url, init = {}) => {
    const u = String(url);
    if (!u.startsWith('http://network.test/')) return realFetch(url, init);
    const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
    if (u.endsWith('/oauth/token')) return json(200, { access_token: 'tok', token_type: 'Bearer', expires_in: 3600 });
    assert.strictEqual(u, 'http://network.test/internal/ai-training/check');
    const { subjects } = JSON.parse(init.body);
    network.asked.push(...subjects);
    if (network.down) return json(503, { error: 'down' });
    const out = {};
    for (const s of subjects) if (network.answers[s]) out[s] = { use_for_training: network.answers[s][0], revision: network.answers[s][1] };
    return json(200, { subjects: out, checked_at: new Date().toISOString() });
};

// ── Media, Community and Content stand-ins ──
const at = '2026-12-20 10:00:00';
const vod = (id, userId, title) => ({ id, user_id: userId, title, visibility: 'public', is_public: true, status: 'ready', duration_seconds: 60, created_at: at });
let VODS = [vod(101, 3, 'Alice builds'), vod(102, 4, 'Bobby builds'), vod(105, 5, 'Carol builds'), vod(107, 7, 'Erin builds')];
const CLIPS = [{ id: 201, user_id: 3, channel_user_id: 4, title: 'Alice clipped Bobby', visibility: 'public', is_public: true, status: 'ready', auto_generated: false, duration_seconds: 20, created_at: at }];
const PASTES = [{ slug: 'alice-note', title: 'Alice notes', username: 'alice', subject_id: OFF, content: 'x', visibility: 'public', origin: 'user', created_at: at }];
let vodsGate = null;
const media = require('../server/media-client');
media.listVods = async (q = {}) => {
    if (vodsGate) await vodsGate;
    const rows = VODS.filter((v) => q.user_id == null || String(v.user_id) === String(q.user_id));
    return { vods: rows.map((v) => ({ ...v })), total: rows.length };
};
media.listClips = async (q = {}) => {
    const rows = CLIPS.filter((c) => (q.user_id == null || String(c.user_id) === String(q.user_id))
        && (q.channel_user_id == null || String(c.channel_user_id) === String(q.channel_user_id)));
    return { clips: rows.map((c) => ({ ...c })), total: rows.length };
};
media.request = async () => { throw new media.MediaApiError('stubbed', 0, null); };
const pastesClient = require('../server/pastes-client');
pastesClient.listPastes = async () => ({ pastes: PASTES.map((p) => ({ ...p })), total: PASTES.length });
pastesClient.request = async (_m, _p, { query = {} } = {}) => {
    const rows = PASTES.filter((p) => !query.username || p.username === query.username);
    return { pastes: rows.map((p) => ({ ...p })), total: rows.length };
};
let CONTENT = [];
require('../server/content/feed').page = async () => ({ items: CONTENT.map((it) => ({ ...it })), partial: false, sources: { media: 'ok' } });
const identitySync = require('../server/auth/identity-sync');
const realSubjectsOf = identitySync.subjectsOf;

// ── The app ──
const express = require('express');
const app = express();
app.post('/internal/network-events', express.json({ verify: (req, res, buf) => { req.rawBody = buf; } }), require('../server/auth/network-events').handler);
require('../server/seo').register(app);

let base;
const get = async (p, headers = {}) => { const r = await realFetch(base + p, { headers }); return { status: r.status, headers: r.headers, body: await r.text() }; };
const settle = () => new Promise((r) => setTimeout(r, 60));   // the background read
let seq = 0;
const deliver = async (subject, use, revision) => {
    const ev = { event_id: ids.newId('event'), event_type: 'network.ai_training.changed', version: 1, source: 'network', actor: { type: 'user', id: subject },
        timestamp: new Date().toISOString(), visibility: 'internal', subject: { type: 'user', id: subject, revision }, payload: { subject_id: subject, revision, use_for_training: use } };
    const raw = JSON.stringify({ event: ev, seq: ++seq });
    return (await realFetch(`${base}/internal/network-events`, { method: 'POST', headers: { 'content-type': 'application/json', ...signDeliveryHeaders(raw, process.env.LIVE_EVENTS_SECRET) }, body: raw })).status;
};
const saysNo = (r, what) => {
    assert.strictEqual(r.status, 200, `${what}: answered`);
    assert.strictEqual(r.headers.get('content-signal'), 'search=yes, ai-input=yes, ai-train=no', `${what}: Content-Signal says ai-train=no`);
    assert.match(String(r.headers.get('x-robots-tag')), /noai, noimageai/, `${what}: X-Robots-Tag says noai`);
    assert.doesNotMatch(String(r.headers.get('x-robots-tag')), /noindex/, `${what}: still indexed`);
};
const saysNothing = (r, what) => {
    assert.strictEqual(r.status, 200, `${what}: answered`);
    assert.strictEqual(r.headers.get('content-signal'), null, `${what}: no Content-Signal`);
    assert.strictEqual(r.headers.get('x-robots-tag'), null, `${what}: no X-Robots-Tag`);
};

const server = http.createServer(app).listen(0, '127.0.0.1', async () => {
    try {
        await db.initDb();
        const d = db.getDb();
        await d.prepare(`INSERT INTO users (id, username, display_name, email, password_hash, role) OVERRIDING SYSTEM VALUE VALUES
            (3, 'alice', 'Alice', 'a@x', 'x', 'streamer'), (4, 'bobby', 'Bobby', 'b@x', 'x', 'streamer'),
            (5, 'carol', 'Carol', 'c@x', 'x', 'streamer'), (7, 'erin_', 'Erin', 'e@x', 'x', 'streamer')`).run();
        await d.prepare(`INSERT INTO linked_accounts (user_id, service, service_user_id, service_username, subject_id) VALUES
            (3, 'network', '30', 'alice', ?), (4, 'network', '40', 'bobby', ?), (5, 'network', '50', 'carol', ?)`).run(OFF, ON, DOWN);
        for (const id of [3, 4, 5, 7]) await db.ensureChannel(id);
        base = `http://127.0.0.1:${server.address().port}`;
        const aiTraining = require('../server/auth/ai-training');

        // The switch here is off by default: nothing is asked and no feed changes.
        delete process.env.LIVE_AI_TRAINING_SIGNALS;
        const plainAlice = await get('/@alice/feed.xml');
        saysNothing(plainAlice, 'switch off here: an "off" owner');
        saysNothing(await get('/vods/feed.xml'), 'switch off here: the open feed');
        await settle();
        assert.deepStrictEqual(network.asked, [], 'switch off here: Network is not asked');

        process.env.LIVE_AI_TRAINING_SIGNALS = 'on';

        // Nobody known yet is a no; the feed does not wait for Network.
        saysNo(await get('/@bobby/feed.xml'), 'an "on" owner not known yet');
        await settle();
        assert.ok(network.asked.includes(ON), 'asked behind the feed');

        // Owner off: their channel feed says no, in both formats, every section, empty or not; it keeps its items.
        const alice = await get('/@alice/feed.xml');
        saysNo(alice, 'owner off, videos');
        assert.ok(alice.body.includes('<title>Alice builds</title>'), 'owner off: the feed keeps its items');
        assert.strictEqual(alice.body, plainAlice.body, 'owner off: the same feed as before, only the signal is new');
        assert.notStrictEqual(alice.headers.get('etag'), plainAlice.headers.get('etag'), 'owner off: a new ETag');
        assert.strictEqual((await get('/@alice/feed.xml', { 'if-none-match': plainAlice.headers.get('etag') })).status, 200, 'owner off: no 304 for the yes copy');
        saysNo(await get('/@alice/feed.atom'), 'owner off, Atom');
        saysNo(await get('/@alice/feed.xml?section=pastes'), 'owner off, pastes');
        const empty = await get('/@alice/feed.xml?section=clips');
        assert.doesNotMatch(empty.body, /<item>/, 'alice has no clips of her channel');
        saysNo(empty, 'owner off, an empty section');
        assert.strictEqual(empty.headers.get('cache-control'), 'no-store', 'channel feeds stay no-store');

        // Owner on: the feed as always.
        const bobby = await get('/@bobby/feed.xml');
        saysNothing(bobby, 'owner on, videos');
        assert.strictEqual((await get('/@bobby/feed.xml', { 'if-none-match': bobby.headers.get('etag') })).status, 304, 'owner on: 304 as always');
        // A clip of Bobby's stream that Alice took: her no counts on his clips feed.
        saysNo(await get('/@bobby/feed.xml?section=clips'), 'an "off" clipper on an "on" channel');
        saysNo(await get('/@alice/feed.xml?section=clips-taken'), 'clips the "off" owner took');

        // No Network account, or Network has no answer: no.
        saysNo(await get('/@erin_/feed.xml'), 'an owner with no Network account');
        saysNo(await get('/@carol/feed.xml'), 'an owner Network does not answer for');

        // Open feeds: anyone in it said no → no; all items stay.
        const open = await get('/vods/feed.xml');
        saysNo(open, 'the open VOD feed with an "off" owner in it');
        for (const t of ['Alice builds', 'Bobby builds', 'Carol builds', 'Erin builds']) assert.ok(open.body.includes(`<title>${t}</title>`), `${t} stays in`);
        assert.strictEqual(open.headers.get('cache-control'), 'public, max-age=300', 'open feeds keep their cache');
        VODS = VODS.filter((v) => v.user_id === 4);
        const onlyOn = await get('/vods/feed.xml');
        saysNothing(onlyOn, 'the open VOD feed with only "on" owners');
        saysNo(await get('/clips/feed.xml'), 'the open clip feed: the clipper said no');
        saysNo(await get('/pastes/feed.xml'), 'the open paste feed: its author said no');
        CONTENT = [{ kind: 'vod', id: 102, href: '/vod/102', title: 'Bobby builds', created_at: '2026-12-20T10:00:00.000Z', creator_subject_id: ON }];
        saysNothing(await get('/feed.xml'), 'the content feed with only "on" people');
        CONTENT.push({ kind: 'clip', id: 201, href: '/clip/201', title: 'Alice clipped Bobby', created_at: '2026-12-20T10:00:00.000Z', channel_subject_id: ON, creator_subject_id: OFF });
        saysNo(await get('/feed.xml'), 'the content feed with an "off" clipper');
        CONTENT = [{ kind: 'paste', id: 'p1', href: '/p/p1', title: 'Someone', created_at: '2026-12-20T10:00:00.000Z', channel: { username: 'x', display_name: 'X' } }];
        saysNo(await get('/feed.xml'), 'the content feed with a paste by nobody Live knows');

        // A subject lookup that failed is a no, not "nobody here".
        identitySync.subjectsOf = async () => { throw new Error('db down'); };
        saysNo(await get('/vods/feed.xml'), 'a failed subject lookup');
        identitySync.subjectsOf = realSubjectsOf;
        saysNothing(await get('/vods/feed.xml'), 'the lookup back');

        // An "off" that arrives while the list loads counts, and a cached yes is not confirmed with a 304 after it.
        let open1; vodsGate = new Promise((r) => { open1 = r; });
        const waiting = get('/@bobby/feed.xml');
        await settle();
        assert.ok([200, 204].includes(await deliver(ON, false, 2)), 'the "off" event is taken');
        open1(); vodsGate = null;
        saysNo(await waiting, 'owner turned off while the feed loaded');
        const after = await get('/@bobby/feed.xml', { 'if-none-match': bobby.headers.get('etag') });
        assert.strictEqual(after.status, 200, 'no 304 for the copy that said yes');
        saysNo(after, 'owner off after the event');
        saysNo(await get('/vods/feed.xml'), 'the open feed after the event');
        // A late older "on" changes nothing.
        await deliver(ON, true, 1);
        await settle();
        saysNo(await get('/@bobby/feed.xml'), 'a late older "on" event');

        // Network down: a person it never answered for is a no.
        aiTraining._reset();
        network.down = true;
        await get('/@bobby/feed.xml');
        await settle();
        saysNo(await get('/@bobby/feed.xml'), 'Network down');
        network.down = false;

        quiet('ai training feeds: ok');
        server.close();
        process.exit(0);
    } catch (e) {
        console.error = quiet;
        quiet(e);
        process.exit(1);
    }
});
