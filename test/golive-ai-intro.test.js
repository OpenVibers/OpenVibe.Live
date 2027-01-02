'use strict';
// The AI card on Go live (the owner, change list 11): someone who has never streamed sees what the AI does for them,
// before the Go live button, each row with the switch that already stores it; gone after the first stream or one press
// on Got it, kept on the account (server/streaming/ai-intro.js, public/js/broadcast-workspace.js _glAiIntroLoad).
//   - the server: shown only to an account with no stream and no Got it; Got it is per account and kept once (two at
//     once are one); a failed read is 503 with show:false, never "show"; signed out is 401;
//   - the page: a late answer (another account, another slot, a stream started) draws nothing; a failed read draws
//     nothing, and a row whose state could not be read is left out, not shown as off; the rows drive the switches that
//     exist (one state with Details); a press after an account switch changes nothing; Got it posts once.
//   node test/golive-ai-intro.test.js
const assert = require('assert');
const fs = require('fs');
const http = require('http');
const path = require('path');
const vm = require('vm');
process.env.NODE_ENV = 'test';
console.log = () => {};
console.warn = () => {};

const root = path.join(__dirname, '..');
const ws = fs.readFileSync(path.join(root, 'public/js/broadcast-workspace.js'), 'utf8');
const bc = fs.readFileSync(path.join(root, 'public/js/broadcast.js'), 'utf8');
const css = fs.readFileSync(path.join(root, 'public/css/features/broadcast.css'), 'utf8');

async function server() {
    const db = require('../server/db/database');
    await db.initDb();
    const raw = db.getDb();
    const auth = require('../server/auth/auth');
    const signIn = async (req) => { const u = await db.getUserById(Number(req.headers['x-test-user'] || 0)); if (u) req.user = u; return u; };
    auth.requireAuth = async (req, res, next) => ((await signIn(req)) ? next() : res.status(401).json({ error: 'Authentication required' }));
    auth.optionalAuth = async (req, res, next) => { await signIn(req); next(); };

    // Run again on the same database: start from nothing of ours.
    await db.run('DELETE FROM streams WHERE user_id IN (5101, 5102, 5103)');
    await db.run("DELETE FROM app_state WHERE key IN ('ai_intro_done:5101', 'ai_intro_done:5102', 'ai_intro_done:5103')");
    await db.run('DELETE FROM channels WHERE user_id IN (5101, 5102, 5103)');
    await db.run('DELETE FROM users WHERE id IN (5101, 5102, 5103)');
    await raw.prepare(`INSERT INTO users (id, username, display_name, email, password_hash, role) OVERRIDING SYSTEM VALUE VALUES
        (5101, 'aiintro_new', 'New', 'n@x', 'x', 'user'), (5102, 'aiintro_old', 'Old', 'o@x', 'x', 'streamer'), (5103, 'aiintro_two', 'Two', 't@x', 'x', 'user')`).run();
    const ch = await db.ensureChannel(5102);
    // A streamer from before this release: streams of theirs exist, so no card.
    await raw.prepare(`INSERT INTO streams (user_id, channel_id, title, protocol, is_live, started_at, ended_at) VALUES (5102, ?, 'old', 'webrtc', 0, ov_now(), ov_now())`).run(ch.id);

    const express = require('express');
    const app = express();
    app.use(express.json());
    app.use('/api/streams', require('../server/streaming/routes'));
    const srv = http.createServer(app).listen(0, '127.0.0.1');
    await new Promise((r) => srv.once('listening', r));
    const base = `http://127.0.0.1:${srv.address().port}/api/streams`;
    const call = (method, p, uid) => fetch(base + p, { method, headers: { 'content-type': 'application/json', ...(uid ? { 'x-test-user': String(uid) } : {}) }, body: method === 'POST' ? '{}' : undefined })
        .then(async (r) => ({ status: r.status, body: await r.json(), cache: r.headers.get('cache-control') }));
    try {
        const first = await call('GET', '/ai-intro', 5101);
        assert.deepStrictEqual([first.status, first.body.show], [200, true], 'never streamed: the card shows');
        assert.match(first.cache || '', /no-store/, 'per account, never cached');
        assert.strictEqual((await call('GET', '/ai-intro', 5102)).body.show, false, 'a streamer from before: no card');
        assert.strictEqual((await call('GET', '/ai-intro')).status, 401, 'signed out: no answer');

        // Got it, pressed twice at once: both answer, one record, and only for that account.
        const both = await Promise.all([call('POST', '/ai-intro/done', 5101), call('POST', '/ai-intro/done', 5101)]);
        assert.deepStrictEqual(both.map((r) => r.status), [200, 200]);
        const key = require('../server/streaming/ai-intro').stateKey(5101);
        const kept = await db.getState(key);
        assert.ok(kept && !Number.isNaN(Date.parse(kept)), 'Got it is kept on the account');
        assert.strictEqual((await db.all('SELECT key FROM app_state WHERE key = ?', [key])).length, 1, 'one record');
        assert.strictEqual((await call('GET', '/ai-intro', 5101)).body.show, false, 'gone after Got it');
        assert.strictEqual((await call('GET', '/ai-intro', 5103)).body.show, true, 'another account still sees it');
        await new Promise((r) => setTimeout(r, 5));
        await call('POST', '/ai-intro/done', 5101);
        assert.strictEqual(await db.getState(key), kept, 'a later press keeps the first time');

        // A failed read is not "never streamed": 503 and show false, for the stream lookup and for the Got it lookup.
        const get = db.get, getState = db.getState;
        db.get = async (sql, args) => { if (/FROM streams/.test(sql)) throw new Error('pool down'); return get(sql, args); };
        const broken = await call('GET', '/ai-intro', 5103);
        assert.deepStrictEqual([broken.status, broken.body.show], [503, false], 'a failed stream lookup shows no card');
        db.get = get;
        db.getState = async () => { throw new Error('pool down'); };
        assert.deepStrictEqual([(await call('GET', '/ai-intro', 5103)).status, (await call('GET', '/ai-intro', 5103)).body.show], [503, false]);
        assert.strictEqual((await call('POST', '/ai-intro/done', 5103)).status, 200, 'Got it does not read first');
        db.getState = getState;
        const run = db.run;
        db.run = async (sql, args) => { if (/app_state/.test(sql)) throw new Error('pool down'); return run(sql, args); };
        assert.strictEqual((await call('POST', '/ai-intro/done', 5101)).status, 503, 'a failed save says so');
        db.run = run;

        // The first stream: a row in streams, and the card is gone.
        await raw.prepare(`INSERT INTO streams (user_id, title, protocol, is_live, started_at) VALUES (5103, 'first', 'webrtc', 1, ov_now())`).run();
    } finally { srv.close(); }
    const fresh = require('../server/streaming/ai-intro');
    assert.strictEqual(await fresh.shouldShow(5103), false, 'gone after the first stream, without Got it');
    await assert.rejects(fresh.shouldShow(0), /no account/, 'no account is not a yes');
}

// ── The page: the real functions, cut from the shipped file, on a small DOM ──
function slice(from, to, src = ws) {
    const a = src.indexOf(from), b = src.indexOf(to, a);
    assert.ok(a > 0 && b > a, `found ${from}`);
    return src.slice(a, b);
}

function page({ answers, user = { id: 7 }, channel = { ai_derivation_enabled: 1, ai_overview_pref: 'auto' }, channelKnown = true }) {
    const { parseHTML } = require('linkedom');
    const { window } = parseHTML(`<html><body>
        <section class="gl-ai-intro" id="gl-ai-intro" hidden></section>
        <input type="checkbox" id="gl-ai-moments" data-gl-flag="ai_moments" checked>
        <input type="checkbox" id="gl-ai-about" data-gl-flag="ai_about" checked>
        <input type="checkbox" id="bc-ws-vod-recording" checked>
        <div id="bc-ws-aiv" data-ms="11"></div><div id="bc-active-list"></div></body></html>`);
    // linkedom keeps the checked attribute apart from the property; a browser starts the property from it.
    for (const el of window.document.querySelectorAll('input[checked]')) el.checked = true;
    const calls = [];
    const toasts = [];
    const ctx = {
        document: window.document, window: {}, console,
        currentUser: user,
        _wsState: { selectedId: 11, selectedMs: { id: 11 }, channel, channelKnown },
        broadcastState: { streams: new Map() },
        _wsRenderSidebar: () => {}, _glAutoLivePaint: () => {},
        renderStreamItem: () => '', _renderEndedStream: () => '', _bcLoadHealthSummary: () => Promise.resolve(), _updateBroadcastTopTabs: () => {},
        toast: (m, k) => toasts.push([m, k]),
        slotChanged: 0,
        _wsSlotSettingChanged: () => { ctx.slotChanged += 1; },
        api: (url, opts = {}) => { calls.push([opts.method || 'GET', url, opts.body]); const a = answers[`${opts.method || 'GET'} ${url}`]; return typeof a === 'function' ? a() : Promise.resolve(a); },
    };
    vm.createContext(ctx);
    vm.runInContext(slice('function _glChannelFlag(kind)', '/* Video quality with the kit'), ctx);
    // The live-status refresh broadcast.js calls on every start and end, and the server's live list (any device).
    vm.runInContext(slice('function updateWorkspaceLiveStatus()', '/* ── Uptime'), ctx);
    vm.runInContext(slice('async function loadExistingStreams(', '/** How long ago, in words', bc), ctx);
    return { ctx, doc: window.document, calls, toasts };
}
const tick = () => new Promise((r) => setTimeout(r, 0));
const deferred = () => { let resolve, reject; const p = new Promise((a, b) => { resolve = a; reject = b; }); return { p, resolve, reject }; };

async function client() {
    // Shown: four rows, each the switch's real state; the owner's line; Got it.
    {
        const { ctx, doc } = page({ answers: { 'GET /streams/ai-intro': { show: true }, 'GET /ai-viewers/config': { config: { enabled: 0 }, status: { kill_switch: false } } } });
        await ctx._glAiIntroLoad();
        const box = doc.getElementById('gl-ai-intro');
        assert.strictEqual(box.hasAttribute('hidden'), false, 'the card shows');
        const rows = [...box.querySelectorAll('.ovk-set-row')].map((r) => [r.querySelector('b').textContent, r.querySelector('input').hasAttribute('checked')]);
        assert.deepStrictEqual(rows, [['Clips of your best moments', true], ['What they missed, written up', true], ['Searchable streams', true], ['AI viewers in a quiet chat', false]],
            'each row shows what its switch holds: AI viewers stay as they are (off), the card turns nothing on');
        assert.match(box.textContent, /Change any time here or in your dashboard/);
        assert.ok(box.querySelector('button.gl-ai-intro-ok').textContent.includes('Got it'));
        assert.strictEqual(box.querySelectorAll('input[role="switch"]').length, 4, 'a switch on every row');
    }
    // Late answers: the account switched, another slot picked, or a stream started while it waited.
    for (const [what, change] of [
        ['account', (ctx) => { ctx.currentUser = { id: 8 }; }],
        ['slot', (ctx) => { ctx._wsState.selectedId = 12; }],
        ['stream', (ctx) => { ctx.broadcastState.streams.set('s1', { streamData: { managed_stream_id: 11 } }); }],
    ]) {
        const late = deferred();
        const { ctx, doc } = page({ answers: { 'GET /streams/ai-intro': () => late.p, 'GET /ai-viewers/config': { config: { enabled: 1 }, status: { kill_switch: false } } } });
        const run = ctx._glAiIntroLoad();
        change(ctx);
        late.resolve({ show: true });
        await run;
        assert.strictEqual(doc.getElementById('gl-ai-intro').hasAttribute('hidden'), true, `a late answer after the ${what} changed draws nothing`);
    }
    // late-stream-other-slot: the read is out for slot 11 (the one picked) while slot 12 goes live, from this browser
    // (broadcast.js calls updateWorkspaceLiveStatus), from another device (the server's live list), or live and ended
    // again before the answer: that was the first stream, and the late "show" draws nothing.
    for (const [what, change] of [
        ['live here', (ctx) => { ctx.broadcastState.streams.set('s2', { streamData: { managed_stream_id: 12 } }); ctx.updateWorkspaceLiveStatus(); }],
        ['live elsewhere', async (ctx) => { await ctx.loadExistingStreams(); }],
        ['live and ended', (ctx) => {
            ctx.broadcastState.streams.set('s2', { streamData: { managed_stream_id: 12 } }); ctx.updateWorkspaceLiveStatus();
            ctx.broadcastState.streams.delete('s2'); ctx.updateWorkspaceLiveStatus();
        }],
    ]) {
        const late = deferred();
        const { ctx, doc } = page({ answers: { 'GET /streams/ai-intro': () => late.p, 'GET /streams/mine?limit=30&vods=1': { streams: [{ id: 2, managed_stream_id: 12, is_live: 1 }] }, 'GET /ai-viewers/config': { config: { enabled: 0 }, status: { kill_switch: false } } } });
        const run = ctx._glAiIntroLoad();
        await change(ctx);
        late.resolve({ show: true });
        await run;
        const box = doc.getElementById('gl-ai-intro');
        assert.ok(!box || box.hasAttribute('hidden'), `late-stream-other-slot (${what}): no card after the first stream on another slot`);
        // The panel drawn again on this page (a method picked): still none, even with the stream over.
        ctx.broadcastState.streams.clear(); ctx.window._bcMyLive = [];
        if (!doc.getElementById('gl-ai-intro')) { const again = doc.createElement('section'); again.id = 'gl-ai-intro'; again.setAttribute('hidden', ''); doc.body.appendChild(again); }
        await ctx._glAiIntroLoad();
        assert.strictEqual(doc.getElementById('gl-ai-intro').hasAttribute('hidden'), true, `late-stream-other-slot (${what}): not back when the panel is drawn again`);
    }
    // The card is up on slot 11 and slot 12 goes live, here or on another device: it goes.
    for (const [what, change] of [
        ['live here', (ctx) => { ctx.broadcastState.streams.set('s2', { streamData: { managed_stream_id: 12 } }); ctx.updateWorkspaceLiveStatus(); }],
        ['live elsewhere', (ctx) => ctx.loadExistingStreams()],
        ['live here, nothing picked', (ctx) => { ctx._wsState.selectedId = null; ctx.broadcastState.streams.set('s2', { streamData: { managed_stream_id: 12 } }); ctx.updateWorkspaceLiveStatus(); }],
    ]) {
        const { ctx, doc } = page({ answers: { 'GET /streams/ai-intro': { show: true }, 'GET /streams/mine?limit=30&vods=1': { streams: [{ id: 2, managed_stream_id: 12, is_live: 1 }] }, 'GET /ai-viewers/config': { config: { enabled: 0 }, status: { kill_switch: false } } } });
        await ctx._glAiIntroLoad();
        assert.strictEqual(doc.getElementById('gl-ai-intro').hasAttribute('hidden'), false, 'shown first');
        await change(ctx);
        assert.strictEqual(doc.getElementById('gl-ai-intro'), null, `a stream on another slot (${what}) takes the card away`);
    }
    // The server's list with nothing live leaves the card where it is; so does a live refresh with nothing live.
    {
        const { ctx, doc } = page({ answers: { 'GET /streams/ai-intro': { show: true }, 'GET /streams/mine?limit=30&vods=1': { streams: [] }, 'GET /ai-viewers/config': { config: { enabled: 0 }, status: { kill_switch: false } } } });
        await ctx._glAiIntroLoad();
        await ctx.loadExistingStreams();
        ctx.updateWorkspaceLiveStatus();
        assert.strictEqual(doc.getElementById('gl-ai-intro').hasAttribute('hidden'), false, 'nothing live: the card stays');
    }
    // Already live on another slot: no read at all.
    {
        const { ctx, calls } = page({ answers: {} });
        ctx.broadcastState.streams.set('s0', { streamData: { managed_stream_id: 99 } });
        await ctx._glAiIntroLoad();
        assert.strictEqual(calls.length, 0);
    }
    // A failed read draws nothing; a failed AI viewers read leaves that row out (not "off").
    {
        const { ctx, doc } = page({ answers: { 'GET /streams/ai-intro': () => Promise.reject(new Error('503')) } });
        await ctx._glAiIntroLoad();
        assert.strictEqual(doc.getElementById('gl-ai-intro').hasAttribute('hidden'), true, 'a failed read is no card');
    }
    {
        const { ctx, doc } = page({ answers: { 'GET /streams/ai-intro': { show: true }, 'GET /ai-viewers/config': () => Promise.reject(new Error('down')) } });
        await ctx._glAiIntroLoad();
        assert.ok(!doc.getElementById('gl-ai-intro').textContent.includes('AI viewers'), 'an AI viewers state it could not read is not shown as off');
    }
    {
        const { ctx, doc } = page({ answers: { 'GET /streams/ai-intro': { show: true }, 'GET /ai-viewers/config': { config: { enabled: 1 }, status: { kill_switch: true } } } });
        await ctx._glAiIntroLoad();
        assert.ok(!doc.getElementById('gl-ai-intro').textContent.includes('AI viewers'), 'switched off site-wide: no row to press');
    }
    // The channel read failed (_wsLoadManagedStreams keeps {}): AI Moments and the AI summary are not known, so their
    // rows are left out, not shown as "on" for an account that may have turned them off.
    {
        const { ctx, doc } = page({ channel: {}, channelKnown: false, answers: { 'GET /streams/ai-intro': { show: true }, 'GET /ai-viewers/config': { config: { enabled: 0 }, status: { kill_switch: false } } } });
        await ctx._glAiIntroLoad();
        const box = doc.getElementById('gl-ai-intro');
        assert.strictEqual(box.querySelectorAll('input[data-gl-flag]').length, 0, 'a channel state it could not read is not shown as on');
        assert.ok(box.querySelector('#gl-ai-intro-rec'), 'the rows it does know still show');
    }
    // Where channelKnown comes from: the real _wsLoadManagedStreams, its channel read failing and answering.
    for (const [channelAnswer, known] of [[() => Promise.reject(new Error('500')), false], [() => Promise.resolve({ ai_derivation_enabled: 0 }), true]]) {
        // document: the load also shows or hides the Raid button (LIVE_RAID), which is not on this page.
        const ctx = { _wsState: {}, document: { getElementById: () => null }, api: (url) => (url === '/streams/channel' ? channelAnswer() : Promise.resolve({ managed_streams: [] })) };
        vm.createContext(ctx);
        vm.runInContext(`${slice('async function _wsLoadManagedStreams()', 'const _WS_VIS_NAME')}; this.load = _wsLoadManagedStreams;`, ctx);
        await ctx.load();
        assert.strictEqual(ctx._wsState.channelKnown, known, `channel read ${known ? 'answered' : 'failed'}: known is ${known}`);
    }
    // The AI viewers status failed (statusSafe answers { error }): the kill switch is not known, so no row to press.
    {
        const { ctx, doc } = page({ answers: { 'GET /streams/ai-intro': { show: true }, 'GET /ai-viewers/config': { config: { enabled: 0 }, status: { error: 'settings down' } } } });
        await ctx._glAiIntroLoad();
        assert.ok(!doc.getElementById('gl-ai-intro').textContent.includes('AI viewers'), 'an unknown kill switch is not "allowed"');
    }
    // Got it, then the panel is drawn again (a method or source picked) before the save lands, or after it failed:
    // the server still says show, and the card must not come back on this page.
    for (const outcome of ['pending', 'failed']) {
        const save = deferred();
        const { ctx, doc } = page({ answers: { 'GET /streams/ai-intro': { show: true }, 'GET /ai-viewers/config': { config: { enabled: 0 }, status: { kill_switch: false } }, 'POST /streams/ai-intro/done': () => save.p } });
        await ctx._glAiIntroLoad();
        const done = ctx._glAiIntroDone();
        if (outcome === 'failed') { save.reject(new Error('503')); await done; }
        const again = doc.createElement('section');
        again.id = 'gl-ai-intro';
        again.setAttribute('hidden', '');
        doc.body.appendChild(again);
        await ctx._glAiIntroLoad();
        assert.strictEqual(doc.getElementById('gl-ai-intro').hasAttribute('hidden'), true, `Got it (${outcome} save), panel redrawn: the card stays gone`);
        // Another account on the same page still gets its own card.
        ctx.currentUser = { id: 8 };
        await ctx._glAiIntroLoad();
        assert.strictEqual(doc.getElementById('gl-ai-intro').hasAttribute('hidden'), false, `Got it for one account hides nothing for another (${outcome})`);
        if (outcome === 'pending') { save.resolve({ ok: true }); await done; }
    }
    // The rows drive the switches that exist, and Details shows the same state.
    {
        const { ctx, doc, calls } = page({ answers: { 'GET /streams/ai-intro': { show: true }, 'GET /ai-viewers/config': { config: { enabled: 0 }, status: { kill_switch: false } }, 'PUT /streams/channel': {}, 'PUT /ai-viewers/config': {} } });
        await ctx._glAiIntroLoad();
        const box = doc.getElementById('gl-ai-intro');
        const moments = box.querySelector('input[data-gl-flag="ai_moments"]');
        moments.checked = false;
        await ctx._glAiIntroSet('ai_moments', moments);
        assert.strictEqual(JSON.stringify(calls.at(-1)), JSON.stringify(['PUT', '/streams/channel', { ai_derivation_enabled: 0 }]), 'AI Moments: the channel switch');
        assert.strictEqual(doc.getElementById('gl-ai-moments').checked, false, 'Details shows the same');
        const rec = box.querySelector('#gl-ai-intro-rec');
        rec.checked = false;
        await ctx._glAiIntroSet('rec', rec);
        assert.strictEqual(doc.getElementById('bc-ws-vod-recording').checked, false, 'Searchable streams: the slot\'s Record VODs');
        assert.strictEqual(ctx.slotChanged, 1, 'saved the way that switch saves');
        const aiv = box.querySelector('input[data-aiv-enabled]');
        aiv.checked = true;
        await ctx._glAiIntroSet('aiv', aiv);
        assert.strictEqual(JSON.stringify(calls.at(-1)), JSON.stringify(['PUT', '/ai-viewers/config', { enabled: 1 }]), 'AI viewers: their own config');
        assert.strictEqual(calls.filter((c) => c[0] !== 'GET').length, 2, 'no other place stores them');
    }
    // A failed AI viewers save goes back; two presses at once are one save.
    {
        const slow = deferred();
        const { ctx, doc, calls } = page({ answers: { 'GET /streams/ai-intro': { show: true }, 'GET /ai-viewers/config': { config: { enabled: 0 }, status: { kill_switch: false } }, 'PUT /ai-viewers/config': () => slow.p } });
        await ctx._glAiIntroLoad();
        const aiv = doc.querySelector('#gl-ai-intro input[data-aiv-enabled]');
        aiv.checked = true;
        const one = ctx._glAiIntroSet('aiv', aiv);
        assert.strictEqual(aiv.disabled, true, 'held while it saves');
        slow.reject(new Error('Could not save'));
        await one;
        assert.strictEqual(aiv.checked, false, 'a failed save shows what is stored');
        assert.strictEqual(calls.filter((c) => c[0] === 'PUT').length, 1);
    }
    // A press after an account switch changes nothing and the card goes.
    {
        const { ctx, doc, calls } = page({ answers: { 'GET /streams/ai-intro': { show: true }, 'GET /ai-viewers/config': { config: { enabled: 0 }, status: { kill_switch: false } } } });
        await ctx._glAiIntroLoad();
        const moments = doc.querySelector('#gl-ai-intro input[data-gl-flag="ai_moments"]');
        ctx.currentUser = { id: 8 };
        await ctx._glAiIntroSet('ai_moments', moments);
        assert.strictEqual(calls.filter((c) => c[0] !== 'GET').length, 0, 'nothing saved on the other account');
        assert.strictEqual(doc.getElementById('gl-ai-intro'), null, 'the old account\'s card is gone');
    }
    // Got it: the card goes at once, one post even for two presses.
    {
        const { ctx, doc, calls } = page({ answers: { 'GET /streams/ai-intro': { show: true }, 'GET /ai-viewers/config': { config: { enabled: 0 }, status: { kill_switch: false } }, 'POST /streams/ai-intro/done': { ok: true } } });
        await ctx._glAiIntroLoad();
        const btn = doc.querySelector('.gl-ai-intro-ok');
        await Promise.all([ctx._glAiIntroDone(btn), ctx._glAiIntroDone(btn)]);
        assert.strictEqual(doc.getElementById('gl-ai-intro'), null, 'gone');
        assert.strictEqual(calls.filter((c) => c[0] === 'POST').length, 1, 'one post');
    }
    await tick();

    // Where it stands: before the Go live button on a browser slot, before the wait line otherwise, never when live.
    const render = slice('function _wsRenderPanel()', '/* ── The setup\'s one screen');
    assert.ok(render.indexOf('id="gl-ai-intro"') < render.indexOf('id="gl-go-bar"'), 'before Go live');
    assert.ok(/\$\{liveSessionId \? '' : '<section class="gl-ai-intro" id="gl-ai-intro"[^']*'\}\s*<div class="gl-wait"/.test(render), 'before the wait line, not when live');
    assert.ok(/_glAiIntroLoad\(\);\n\}/.test(render), 'loaded after the panel is drawn');
    // 390 and 1280: one column, two from 640 px; 44 px Got it; theme tokens only.
    const block = css.slice(css.indexOf('.gl-ai-intro {'), css.indexOf('.gl-ai-intro-ok {') + 80);
    assert.ok(/\.gl-ai-intro-rows \{[^}]*grid-template-columns: minmax\(0, 1fr\)/.test(block) && /@media \(min-width: 640px\)[\s\S]*repeat\(2, minmax\(0, 1fr\)\)/.test(block));
    assert.ok(/\.gl-ai-intro-ok \{ min-height: 44px;/.test(block), '44 px Got it');
    assert.ok(!/#[0-9a-f]{3,8}\b|rgba?\(/i.test(block), 'theme tokens only');
}

(async () => {
    await server();
    await client();
    process.stdout.write('go live AI card: never streamed only, kept per account, late or failed answers draw nothing, the existing switches only\n');
    process.exit(0);
})().catch((err) => { process.stderr.write(`${err && err.stack || err}\n`); process.exit(1); });
