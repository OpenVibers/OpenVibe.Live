'use strict';
// A channel owner's "Use my public posts for AI training" switch (OpenVibe.Network) on Live's pages about them
// (server/auth/ai-training.js, server/seo/pages.js, server/agent-pages.js, server/web/shell.js): the channel page (the
// live stream's page too), a stream slot, the embed and popout players, the after-show report and the Markdown twin. Mounted as server/index.js mounts
// them, with Network stubbed at fetch and the event delivered signed to POST /internal/network-events.
//   - owner off: noai, noimageai in the robots meta (still index) and in X-Robots-Tag; the twin says ai-train=no;
//   - owner on: nothing changes (the page is the one Live sends with the switch off here);
//   - Network not answering, or a person not known yet: no; the first paint does not wait for Network;
//   - an event turns a kept page off at once; a late or repeated event, or a check that was on its way, does not undo it;
//   - five page loads at once ask Network once; with LIVE_AI_TRAINING_SIGNALS off nothing is asked and nothing changes.
//   node test/ai-training-pages.test.js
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
const auth = require('../server/auth/auth');
auth.optionalAuth = (req, res, next) => next();

const OFF = ids.newId('user'), ON = ids.newId('user'), DOWN = ids.newId('user'), MANY = ids.newId('user');

// ── OpenVibe.Network stand-in: the token endpoint and POST /internal/ai-training/check ──
const network = { down: false, delayMs: 0, answers: { [OFF]: [false, 1], [ON]: [true, 1], [MANY]: [true, 0] }, asked: [] };
const realFetch = globalThis.fetch;
globalThis.fetch = async (url, init = {}) => {
    const u = String(url);
    if (!u.startsWith('http://network.test/')) return realFetch(url, init);
    const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
    if (u.endsWith('/oauth/token')) return json(200, { access_token: 'tok', token_type: 'Bearer', expires_in: 3600 });
    assert.strictEqual(u, 'http://network.test/internal/ai-training/check');
    assert.strictEqual(init.headers.authorization, 'Bearer tok');
    const { subjects } = JSON.parse(init.body);
    network.asked.push(...subjects);
    if (network.delayMs) await new Promise((r) => setTimeout(r, network.delayMs));
    if (network.down) return json(503, { error: 'down' });
    const out = {};
    for (const s of subjects) if (network.answers[s]) out[s] = { use_for_training: network.answers[s][0], revision: network.answers[s][1] };
    return json(200, { subjects: out, checked_at: new Date().toISOString() });
};

// ── OpenVibe.Media and the report stand-ins: nothing listed ──
const media = require('../server/media-client');
media.listVods = async () => ({ vods: [], total: 0 });
media.listClips = async () => ({ clips: [], total: 0 });
media.request = async () => { throw new media.MediaApiError('stubbed', 0, null); };
require('../server/media-proxy/lookups').userPastes = async () => ({ pastes: [], total: 0 });
require('../server/recap/recap').getRecap = async (id) => (Number(id) === 77 ? {
    ai: false, vod: null, streamer: { id: 3, username: 'alice', display_name: 'Alice' },
    stream: { id: 77, title: 'Build night', ended_at: '2026-12-01 20:00:00', duration_seconds: 3600 },
    write: { headline: 'Build night', summary: 'A table got built.', grade: 'A' },
} : null);
// The readers take the report with what it was read from (recap.storedRecap) and serve it only while it is still stored
// so after their waits (recap.unchangedSince): this stand-in is never rewritten.
require('../server/recap/recap').storedRecap = async (id) => { const report = await require('../server/recap/recap').getRecap(id); return report ? { id: Number(id), json: 'stand-in', report } : null; };
require('../server/recap/recap').unchangedSince = async () => true;
// The report is everyone's (its Rundown audience is Everyone and Media hides no part of it): a stranger may read its head.
require('../server/recap/recap').shownToEveryone = async (id) => Number(id) === 77;

// ── The app, mounted as server/index.js mounts it ──
const express = require('express');
const seo = require('../server/seo');
const app = express();
app.post('/internal/network-events', express.json({ verify: (req, res, buf) => { req.rawBody = buf; } }), require('../server/auth/network-events').handler);
seo.register(app);
require('../server/agent-pages').mount(app);
require('../server/net/egress').fetchText = async () => ({ status: 200, text: '{"sites":["https://openvibe.live"]}' });
const embed = require('../server/streaming/channel-embed');
app.get('/embed/:username', embed.page);
app.get(['/@:username/popout', '/@:username/:slot/popout'], embed.popout);
const sendShell = require('../server/web/shell').createSendShell({
    shellHtml: seo.shellHtml, sendDocument: async () => false,
    assets: { setNoCache: (res) => res.setHeader('Cache-Control', 'no-cache'), cspReportOnly: () => '' },
});
app.get('*', require('../server/web/page-status').spaFallback((res, urlPath) => sendShell(res, urlPath)));

let base;
const get = async (p) => { const r = await realFetch(base + p); return { status: r.status, headers: r.headers, body: await r.text() }; };
const robotsOf = (html) => [...html.slice(0, html.search(/<\/head>/i)).matchAll(/<meta name="robots" content="([^"]+)">/g)].map((m) => m[1]).join(' | ');
const settle = () => new Promise((r) => setTimeout(r, 60));   // the background read
let seq = 0;
const deliver = async (subject, use, revision) => {
    const ev = { event_id: ids.newId('event'), event_type: 'network.ai_training.changed', version: 1, source: 'network', actor: { type: 'user', id: subject },
        timestamp: new Date().toISOString(), visibility: 'internal', subject: { type: 'user', id: subject, revision }, payload: { subject_id: subject, revision, use_for_training: use } };
    const raw = JSON.stringify({ event: ev, seq: ++seq });
    return (await realFetch(`${base}/internal/network-events`, { method: 'POST', headers: { 'content-type': 'application/json', ...signDeliveryHeaders(raw, process.env.LIVE_EVENTS_SECRET) }, body: raw })).status;
};
const saysNo = (page, what) => {
    assert.strictEqual(page.status, 200, `${what}: answered`);
    assert.match(robotsOf(page.body), /noai, noimageai/, `${what}: robots meta says noai`);
    assert.doesNotMatch(robotsOf(page.body), /noindex/, `${what}: still indexed`);
    assert.match(String(page.headers.get('x-robots-tag')), /noai, noimageai/, `${what}: X-Robots-Tag says noai`);
};
const saysNothing = (page, what) => {
    assert.strictEqual(page.status, 200, `${what}: answered`);
    assert.doesNotMatch(robotsOf(page.body), /noai/, `${what}: robots meta as always`);
    assert.doesNotMatch(String(page.headers.get('x-robots-tag')), /noai/, `${what}: no noai header`);
};
const twin = async (p) => {
    const r = await get(p);
    assert.strictEqual(r.status, 200, `${p} answered`);
    assert.match(r.headers.get('content-type'), /^text\/markdown/);
    return { signal: r.headers.get('content-signal'), robots: r.headers.get('x-robots-tag'), body: r.body };
};

const server = http.createServer(app).listen(0, '127.0.0.1', async () => {
    try {
        await db.initDb();
        const d = db.getDb();
        await d.prepare(`INSERT INTO users (id, username, display_name, email, password_hash, role) OVERRIDING SYSTEM VALUE VALUES
            (3, 'alice', 'Alice', 'a@x', 'x', 'streamer'), (4, 'bobby', 'Bobby', 'b@x', 'x', 'streamer'), (5, 'carol', 'Carol', 'c@x', 'x', 'streamer'),
            (6, 'davey', 'Davey', 'd@x', 'x', 'streamer'), (7, 'erin_', 'Erin', 'e@x', 'x', 'streamer')`).run();
        await d.prepare(`INSERT INTO linked_accounts (user_id, service, service_user_id, service_username, subject_id) VALUES
            (3, 'network', '30', 'alice', ?), (4, 'network', '40', 'bobby', ?), (5, 'network', '50', 'carol', ?), (6, 'network', '60', 'davey', ?)`).run(OFF, ON, DOWN, MANY);
        for (const id of [3, 4, 5, 6, 7]) await db.ensureChannel(id);
        base = `http://127.0.0.1:${server.address().port}`;
        const pages = require('../server/seo/pages');
        const aiTraining = require('../server/auth/ai-training');

        // The switch here is off by default: nothing is asked and no page changes.
        delete process.env.LIVE_AI_TRAINING_SIGNALS;
        const plainOn = await get('/@bobby');
        saysNothing(plainOn, 'switch off here: an "on" owner');
        saysNothing(await get('/@alice'), 'switch off here: an "off" owner');
        assert.match((await twin('/@alice.md')).signal, /ai-train=yes/, 'switch off here: the twin as always');
        assert.strictEqual(aiTraining.trainNow(OFF), undefined, 'switch off here: no answer at all');
        await settle();
        assert.deepStrictEqual(network.asked, [], 'switch off here: Network is not asked');

        process.env.LIVE_AI_TRAINING_SIGNALS = 'on';
        pages._clearCache();

        // Owner off. The first paint does not wait: nobody known yet is off, and the read runs behind it.
        const first = await get('/@alice');
        saysNo(first, 'owner off, first paint');
        await settle();
        assert.deepStrictEqual(network.asked, [OFF], 'asked once, behind the page');
        saysNo(await get('/@alice'), 'owner off, kept page');
        saysNo(await get('/@alice?section=videos'), 'owner off, a section page');
        const rendered = await require('../server/agent-pages').createAgentPages().renderPublicPage('/@alice', { query: new URLSearchParams() });
        assert.strictEqual(rendered.train, false, 'owner off: the twin renderer passes train: false');
        const offTwin = await twin('/@alice.md');
        assert.strictEqual(offTwin.signal, 'search=yes, ai-input=yes, ai-train=no', 'owner off: the twin says ai-train=no');
        assert.match(String(offTwin.robots), /noai, noimageai/, 'owner off: the twin header says noai');
        assert.match(offTwin.body, /^---[\s\S]*signal: "?search=yes, ai-input=yes, ai-train=no/m, 'owner off: the twin frontmatter says it');
        saysNo(await get('/recap/77'), 'owner off, the stream report');
        assert.match((await twin('/recap/77.md')).signal, /ai-train=no/, 'owner off, the report twin');
        const slot = await get('/@alice/main');
        assert.strictEqual(slot.status, 200, 'the stream slot answers');
        assert.match(robotsOf(slot.body), /noai, noimageai/, 'owner off, the stream slot meta');
        assert.match(String(slot.headers.get('x-robots-tag')), /noai, noimageai/, 'owner off, the stream slot header');
        for (const p of ['/embed/alice', '/@alice/popout']) {
            const player = await get(p);
            assert.strictEqual(player.status, 200, `${p} answers`);
            assert.match(robotsOf(player.body), /^noindex, noai, noimageai$/, `owner off, ${p} meta`);
            assert.match(String(player.headers.get('x-robots-tag')), /^noindex, noai, noimageai$/, `owner off, ${p} header`);
        }

        // Owner on: after the read, the page is the one sent with the switch off here.
        await get('/@bobby'); await settle();
        const on = await get('/@bobby');
        saysNothing(on, 'owner on');
        assert.strictEqual(robotsOf(on.body), robotsOf(plainOn.body), 'owner on: the same robots meta');
        assert.strictEqual((await twin('/@bobby.md')).signal, 'search=yes, ai-input=yes, ai-train=yes', 'owner on: the twin says yes');
        saysNothing(await get('/@bobby/main'), 'owner on, the stream slot');
        for (const p of ['/embed/bobby', '/@bobby/popout']) {
            const player = await get(p);
            assert.deepStrictEqual([player.status, robotsOf(player.body), player.headers.get('x-robots-tag')], [200, 'noindex', 'noindex'], `owner on, ${p} as always`);
        }

        // An event turns the kept page off at once; a late "on" with an older revision does not bring it back.
        assert.strictEqual(await deliver(ON, false, 2), 204);
        saysNo(await get('/@bobby'), 'turned off by the event, kept page dropped');
        assert.strictEqual(await deliver(ON, true, 1), 204);
        assert.strictEqual(await deliver(ON, false, 2), 204, 'the same event again');
        await settle();
        saysNo(await get('/@bobby'), 'a late or repeated event changes nothing');
        // Turned on again: yes once the reader holds it.
        assert.strictEqual(await deliver(ON, true, 3), 204);
        await settle();
        saysNothing(await get('/@bobby'), 'turned on again');
        // A check on its way while the owner turns it off does not undo the event.
        network.answers[ON] = [true, 3];
        network.delayMs = 150;
        const asked = network.asked.length;
        pages._clearCache();
        await get('/@bobby?page=1');
        aiTraining._reset();   // the reader forgot: the next load asks again, slowly
        await get('/@bobby');
        assert.strictEqual(await deliver(ON, false, 4), 204);
        await new Promise((r) => setTimeout(r, 250));
        network.delayMs = 0;
        assert.ok(network.asked.length > asked, 'a check was on its way');
        saysNo(await get('/@bobby'), 'the late check answer did not undo the event');

        // Network not answering: no, and still no after the read failed; the twin too.
        network.down = true;
        saysNo(await get('/@carol'), 'Network down, first paint');
        await settle();
        saysNo(await get('/@carol'), 'Network down, after the failed read');
        assert.match((await twin('/@carol.md')).signal, /ai-train=no/, 'Network down: the twin says no');
        // An account with no Network subject is no too (it has no switch to read).
        saysNo(await get('/@erin_'), 'no Network account');
        network.down = false;

        // Five page loads at once ask Network once (a new reader: after a failure the SDK waits 10 s before asking again).
        aiTraining._reset();
        const before = network.asked.filter((s) => s === MANY).length;
        pages._clearCache();
        network.delayMs = 150;   // the check is still on its way while the other four load
        await Promise.all([1, 2, 3, 4, 5].map(() => get('/@davey')));
        await new Promise((r) => setTimeout(r, 250));
        network.delayMs = 0;
        assert.strictEqual(network.asked.filter((s) => s === MANY).length - before, 1, 'one check for five loads');
        saysNothing(await get('/@davey'), 'owner on at revision 0');

        // Right after a start everybody is asked for in one go: a channel's first visitor, often a crawler, reads the
        // person's own answer (12-24: the first look said no for people who never did).
        aiTraining._reset();
        pages._clearCache();
        saysNo(await get('/@davey'), 'without the warm start the first look says no');
        await settle();
        aiTraining._reset();
        const calls = network.asked.length;
        assert.ok(await aiTraining.warm(db) >= 1, 'somebody said yes');
        assert.ok(network.asked.length > calls);
        pages._clearCache();
        saysNothing(await get('/@davey'), 'the first look after a warm start');
        saysNo(await get('/@alice'), 'and who said no is still no');

        // The home page is about nobody: nothing changes there.
        saysNothing(await get('/'), 'the home page');
        quiet('ai training pages: ok');
        server.close();
        process.exit(0);
    } catch (e) {
        console.error = quiet;
        quiet(e);
        process.exit(1);
    }
});
