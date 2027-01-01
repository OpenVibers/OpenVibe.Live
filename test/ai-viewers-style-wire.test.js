'use strict';

// Real Live director, plan runner, service POST and publication DB; fake loopback
// Chat, credentials and model transport. No viewer text enters a real provider.
const assert = require('node:assert/strict');
const http = require('node:http');
const uid = 4001, sid = 4401, slot = 4501;
const title = 'style fixture';
const heading = 'Channel style (from real chat):';
let chatRows, chatStatus, gateChat, beforeBudget, beforeHeaders, mutateFirstPost, refuseRun;
let localOnlyOn = false; // "Nothing leaves this computer" (local-only.js), saved on the channel's AI config
let aiHeaders = 0;
const posts = [], chatQueries = [];
const db = require('../server/db/database');
// The two clocks the style's freshness bound reads (Date.now and performance.now) stand still while a pass runs, and
// move only as far as a case shifts them. On a busy machine the time a pass really took was added to each case's
// shift, so a prompt Chat answer came out stale and its plan unstyled (12-31: "prompt confirming Chat read styles",
// "the first attempt was styled").
const { performance } = require('node:perf_hooks');
const shift = { wall: 0, mono: 0 };
async function still(pass) {
    const realNow = Date.now, wall = realNow(), mono = performance.now();
    Object.assign(shift, { wall: 0, mono: 0 });
    Date.now = () => wall + shift.wall;
    performance.now = () => mono + shift.mono;
    try { return await pass(); } finally { Date.now = realNow; delete performance.now; }
}

function row(id, userId, over = {}) {
    return { id, user_id: userId, anon_id: null, username: `alias${id}`,
        message: 'ordinary calibration text?', message_type: 'chat', source_platform: null,
        channel_user_id: uid, stream_id: sid, metadata: null, is_global: 0, is_deleted: 0, is_filtered: 0,
        auto_delete_at: null, timestamp: new Date(Date.now()).toISOString(), ...over };   // the still clock, inside a pass
}
function eligible() { return [row(3, 203), row(2, 202), row(1, 201)]; }
const asJson = (res, status, body) => {
    res.writeHead(status, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(body));
};
const mock = http.createServer(async (req, res) => {
    try {
        const url = new URL(req.url, 'http://127.0.0.1');
        if (req.method === 'GET' && url.pathname === '/internal/chat/viewer-style/messages') {
            chatQueries.push(Object.fromEntries(url.searchParams));
            if (gateChat) await gateChat();
            return asJson(res, chatStatus, { messages: chatRows, max_id: chatRows?.[0]?.id ?? null });
        }
        assert.equal(req.method, 'POST');
        assert.equal(url.pathname, '/api/v1/runs');
        let raw = '';
        for await (const chunk of req) raw += chunk;
        const body = JSON.parse(raw);
        assert.equal(body.workflow, 'live.viewers.plan');
        posts.push(body.input.volatile);
        if (refuseRun) {   // AI refuses this run (quota), with its own Retry-After
            res.writeHead(429, { 'Content-Type': 'application/json', 'Retry-After': '120' });
            return res.end(JSON.stringify({ code: 'quota.exceeded', detail: 'fixture quota' }));
        }
        if (mutateFirstPost && posts.length === 1) {
            await mutateFirstPost();
            return asJson(res, 401, { code: 'token.expired' });
        }
        return asJson(res, 200, { run: { status: 'succeeded', output: { skip: true, lines: [] }, usage: { cost_usd: 0 } } });
    } catch (err) {
        asJson(res, 500, { error: err.message });
    }
});

(async () => {
    await db.initDb();
    await db.run("INSERT INTO users (id, username, password_hash) OVERRIDING SYSTEM VALUE VALUES (?, 'fixture-style-owner', 'x')", [uid]);
    const channel = await db.get('INSERT INTO channels (user_id, ai_derivation_enabled) VALUES (?, 1) RETURNING id', [uid]);
    // The channel's AI viewers are on: the live tick rechecks this config row and the slot before every pass.
    await db.run('INSERT INTO channel_ai_config (user_id, enabled, use_shared_key) VALUES (?, 1, 1)', [uid]);
    await db.run("INSERT INTO managed_streams (id, user_id, channel_id, kind, stream_key) OVERRIDING SYSTEM VALUE VALUES (?, ?, ?, 'normal', 'fixture-style-slot')", [slot, uid, channel.id]);
    async function addStream(id) {
        await db.run(`INSERT INTO streams (id,user_id,channel_id,managed_stream_id,title,protocol,is_live,started_at,media_seen_at,broadcast_id)
            OVERRIDING SYSTEM VALUE VALUES (?, ?, ?, ?, ?, 'rtmp', 1, ov_now(), ov_now(), ?)`, [id, uid, channel.id, slot, title, id]);
    }
    await addStream(sid);
    await new Promise((done) => mock.listen(0, '127.0.0.1', done));
    process.env.OV_CHAT_INTERNAL_URL = process.env.OV_AI_INTERNAL_URL = `http://127.0.0.1:${mock.address().port}`;
    process.env.AI_SERVICE = 'remote';
    try {
        const principal = require('../server/net/network-principal');
        principal.configured = () => true;
        // Live gives Chat 5 s to answer. Chat here is a server in this process, and a change a case makes "during the Chat
        // read" happens when that server reads the request: had Live given up first, the pass went on without the change,
        // and a change it never saw was counted against it (12-31, "Chat: the live tick sends nothing after an opt-out":
        // 1 instead of 0, the plan sent before the opt-out was saved). Here Live waits for the answer.
        require('../server/chat/chat-client')._setTimeoutMs(60000);
        principal.serviceHeaders = async (audience) => {
            if (audience === 'openvibe.ai') {
                aiHeaders += 1;
                if (beforeHeaders) await beforeHeaders();
            }
            return {};
        };
        principal.invalidate = () => {};
        const svc = require('../server/ai/ai-service');
        const llm = require('../server/ai/llm');
        llm.isEnabled = async () => true;
        llm.withinBudget = async () => beforeBudget ? await beforeBudget() : true;
        svc.setRecorder(null);
        const engine = require('../server/ai/viewers/engine');
        const budget = require('../server/ai/viewers/budget');
        const settings = require('../server/ai/viewers/settings');
        const context = require('../server/ai/context');
        const poster = require('../server/ai/viewers/poster');
        budget.status = async () => ({ mode: 'normal', active: true });
        settings.isQuietNow = () => false;
        poster.log = async () => {};
        engine._maybeVision = async () => {};
        engine._killActive = async () => false;
        engine._pausedFor = async () => false;
        const schedules = [];
        engine._scheduleTick = (_, delay) => schedules.push(delay);
        // The fixture channel hears and sees nothing (transcribe/vision off), so the real context says it carries
        // neither; a context that does not say counts as carrying both (local-only.js allowsRunNow) and is refused.
        // The director plans from the scoped private context (viewerPlanPrefix / viewerPlanTail, Live#1568): its typed
        // payload, built by the real viewer-plan.js; the style is added only at dispatch.
        const viewerPlan = require('../server/ai/context/viewer-plan');
        context.stablePrefix = context.viewerPlanPrefix = async () => ({ text: 'stable viewer rules', carries: [] });
        context.viewerPlanTail = async ({ intents }) => {
            const data = viewerPlan.payload({ chat: { bot_prior_lines: [] }, transcript: [], rundown: [], recentSound: null,
                intents, mode: 'normal', linesAllowed: 1, botShare: 0 });
            const text = JSON.stringify(data);
            return { data, text, hash: text + intents.map(i => i.text).join('\n'), delta: { newChat: true }, threads: [], chatMaxId: 80, sources: {}, carries: [],
                // This general cached page is not an authorized source of style.
                chatLines: [row(14, 21), row(13, 22), row(12, 23)] };
        };
        // What follows the director's JSON is the dispatch-time style; the JSON itself says what woke the pass.
        const styleOf = (text) => text.slice(text.indexOf(heading));
        const planned = (text) => JSON.parse(text.includes(heading) ? text.slice(0, text.indexOf('\n\n' + heading)) : text);
        const worker = { streamId: sid, userId: uid, cfg: { enabled: 1, use_shared_key: true }, settings: { lines_per_tick: 1, runtime: { muted: [] } },
            stream: await db.getStreamById(sid), bots: [{ username: 'fixturebot' }], intents: [],
            lastChatId: 0, stats: { ticks: 0, cost: 0, skips: 0 }, scheduler: { botShare: () => 0, pending: () => 0, stop: () => {} } };
        engine.workers.set(sid, worker);
        const tick = () => still(() => engine._tick(worker));
        const preview = () => still(() => engine.preview(uid));
        const reset = async () => {
            posts.length = chatQueries.length = schedules.length = 0;
            chatRows = eligible();
            chatStatus = 200;
            gateChat = beforeBudget = beforeHeaders = mutateFirstPost = refuseRun = null;
            worker.refusal = null;   // the AI refusal wait (refusal.js), made fresh by the engine
            worker.lastVolatileHash = null;
            worker.lastDispatchedObservation = null;   // each case is a new observation (the tick sends one once)
            // The live tick stops its own worker when its stream ended or was replaced: each case starts registered.
            worker.stopped = false;
            engine.workers.set(sid, worker);
            worker.intents = [];
            engine.channelControl.delete(uid);
            await db.run("DELETE FROM site_settings WHERE key = 'ai_viewers_enabled'");
            await db.run('UPDATE channels SET ai_derivation_enabled = 1 WHERE user_id = ?', [uid]);
            await db.run('UPDATE streams SET is_live = 1, ended_at = NULL, media_seen_at = ov_now(), broadcast_id = id WHERE id = ?', [sid]);
            await db.run('DELETE FROM streams WHERE id = ?', [sid + 1]);
            await db.run('DELETE FROM agent_streams WHERE managed_stream_id = ?', [slot]);
            await db.run("UPDATE managed_streams SET kind = 'normal', unlisted = false WHERE id = ?", [slot]);
            localOnlyOn = false;
            await db.run('DELETE FROM stream_openre_reservations WHERE stream_id = ?', [sid]);
            await db.run('DELETE FROM openre_sessions WHERE stream_id = ?', [sid]);
        };
        const noStyle = () => { assert.equal(posts.length, 1); assert.ok(!posts[0].includes(heading)); };
        const stop = () => db.run('UPDATE streams SET is_live = 0, ended_at = ov_now() WHERE id = ?', [sid]);
        const optOut = () => db.run('UPDATE channels SET ai_derivation_enabled = 0 WHERE user_id = ?', [uid]);
        const supersede = () => addStream(sid + 1);


        // Between the initial candidate scope and dispatch, Chat's authoritative
        // list may lose a row. Recheck the retained sample after the last Live DB gate.
        // All names and lines are synthetic; only numbers in the calibration are observable.
        for (const enter of [preview, tick]) {
            for (const [label, alter] of [
                ['scope opt-out omission', () => { chatRows = chatRows.slice(1); }],
                ['scope deleted-row omission', () => { chatRows = chatRows.slice(1); }],
                ['scope moderation exclusion', () => { chatRows = [{ ...chatRows[0], is_filtered: 1 }, ...chatRows.slice(1)]; }],
                ['scope relay-policy omission', () => { chatRows = chatRows.slice(1); }],
                ['expired retained line', () => { chatRows = [{ ...chatRows[0], auto_delete_at: new Date(Date.now() - 1).toISOString() }, ...chatRows.slice(1)]; }],
                ['unavailable reconfirmation', () => { chatStatus = 503; }],
                ['malformed reconfirmation', () => { chatRows = { records: chatRows }; }],
                ['new arrival is not in the retained sample', () => { chatRows = [row(40, 240), ...chatRows.slice(1)]; }],
                ['same row ID cannot substitute a different identity', () => { chatRows = [row(3, 240), ...chatRows.slice(1)]; }],
            ]) {
                await reset();
                const original = db.getCurrentViewerDirectorStream;
                let gates = 0;
                db.getCurrentViewerDirectorStream = async (...args) => {
                    const value = await original(...args);
                    if (++gates === 2) alter();
                    return value;
                };
                try {
                    await enter();
                    assert.equal(posts.length, 1, label);
                    assert.ok(!posts[0].includes(heading), label + ': stale sample must not guide');
                    assert.equal(chatQueries.length, 2, label + ': reconfirm after the final Live gate');
                } finally { db.getCurrentViewerDirectorStream = original; }
            }
            await reset();
            gateChat = async () => {
                if (chatQueries.length === 2) chatRows[0].message = 'ordinary recent revision';
            };
            await enter();
            assert.equal(posts.length, 1);
            assert.match(posts[0], /Questions: about 67%/, 'only the current text of a retained eligible row contributes');
            assert.ok(!posts[0].includes('ordinary recent revision'), 'reconfirmation still supplies aggregates only');
            await reset();
            gateChat = async () => {
                if (chatQueries.length === 2) engine.workers.delete(sid);
            };
            try {
                await enter();
                assert.equal(posts.length, 0, 'worker removal during the final scoped read wins');
            } finally { engine.workers.set(sid, worker); }
        }
        await reset();
        const previewOut = await preview();
        await tick();
        assert.equal(posts.length, 2);
        assert.equal(chatQueries.length, 4, 'both entry points reconfirm the scoped candidate sample');
        assert.deepEqual(chatQueries[0], { stream_id: String(sid), channel_user_id: String(uid), limit: '500' });
        assert.ok(chatQueries.every(q => JSON.stringify(q) === JSON.stringify(chatQueries[0])));
        assert.match(posts[0], /Channel style \(from real chat\)/);
        // Preview is the owner's nudge and the tick has no waking moment, so only their style is compared.
        assert.equal(styleOf(posts[0]), styleOf(posts[1]), 'paid Preview and same-sample tick use the same style, independent of the conversation cursor');
        assert.ok(previewOut.volatile_preview.includes(heading));
        assert.ok(!posts.some(text => text.includes('ordinary calibration text?')), 'no raw calibration text leaves this host');

        // Paid Preview before a worker is registered still picks the identical
        // authorized broadcast, not a stale different channel or cached sample.
        await reset();
        engine.workers.delete(sid);
        const roster = require('../server/ai/viewers/roster');
        roster.ensureRoster = async () => worker.bots;
        settings.getSettings = async () => worker.settings;
        db.getChannelAiConfig = async () => worker.cfg;
        const chatReads = require('../server/chat/chat-reads');
        chatReads.channelMaxId = chatReads.channelMaxIdPeek = async () => 0;
        const cold = await preview();
        engine.workers.set(sid, worker);
        await tick();
        assert.equal(styleOf(posts[0]), styleOf(posts[1]));
        assert.ok(cold.volatile_preview.includes(heading));
        assert.equal(cold.context.sources.chatStyle, true, "the owner's Preview says the consented style went in");

        for (const enter of [preview, tick]) {
            await reset();
            chatRows = [row(8, 208, { message_type: 'donation' }), row(7, 207, { is_filtered: 1 }),
                row(6, 206, { source_platform: 'ai' }), row(5, uid), row(4, 204, { stream_id: sid + 1 }), ...eligible().slice(1)];
            await enter(); noStyle();
            await reset(); chatStatus = 503;
            await enter(); noStyle();
            await reset();
            await db.run('UPDATE streams SET media_seen_at = NULL WHERE id = ?', [sid]);
            await enter();
            // The live tick sends no AI run at all without publication proof (the highlight PR's publication gate);
            // Preview still plans, unstyled. Either way Chat is never asked for style.
            if (enter === tick) assert.equal(posts.length, 0, 'the live tick sends nothing for an unpublished stream');
            else noStyle();
            assert.equal(chatQueries.length, 0, 'unpublished is not an eligible media source');
            await reset();
            await db.run('INSERT INTO stream_openre_reservations(stream_id) VALUES (?)', [sid]);
            await enter();
            assert.equal(posts.length + chatQueries.length, 0, 'an unconfirmed mirror reservation is never a current broadcast');
            await reset();
            await db.run('UPDATE streams SET media_seen_at = NULL WHERE id = ?', [sid]);
            await db.run('INSERT INTO stream_openre_reservations(stream_id, published_at) VALUES (?, ov_now())', [sid]);
            await db.run("INSERT INTO openre_sessions(session_id, managed_stream_id, stream_id, state) VALUES ('fixture-live', ?, ?, 'live')", [slot, sid]);
            await enter();
            assert.ok(posts[0]?.includes(heading), 'exact confirmed mirror qualifies rather than requiring native media');
            for (const [visibility, curtain] of [['private', 0], ['unlisted', 0], ['public', 1]]) {
                await reset();
                beforeHeaders = async () => {
                    await db.run("UPDATE managed_streams SET kind = 'agent' WHERE id = ?", [slot]);
                    await db.run("INSERT INTO agent_streams(managed_stream_id, task, visibility, curtain_up) VALUES (?, '{}'::jsonb, ?, ?)", [slot, visibility, curtain]);
                };
                await enter();
                assert.equal(posts.length + chatQueries.length, 0, `header await: no dispatch for ${visibility} curtain=${curtain}`);
            }
            for (const hook of ['budget', 'headers', 'Chat']) {
                for (const [change, oldStream] of [[optOut, true], [stop, false], [supersede, false]]) {
                    await reset();
                    const perform = async () => { await change(); return true; };
                    if (hook === 'budget') beforeBudget = perform;
                    if (hook === 'headers') beforeHeaders = perform;
                    if (hook === 'Chat') gateChat = perform;
                    await enter();
                    // An opt-out of AI derivation: Preview plans unstyled; the live tick (the highlight PR's consent
                    // gate, fail-closed) sends no AI viewer run at all.
                    if (oldStream && enter === preview) noStyle();
                    else if (oldStream) assert.equal(posts.length, 0, `${hook}: the live tick sends nothing after an opt-out`);
                    else assert.equal(posts.length, 0, `${hook}: no plan leaves after the old broadcast ends or is replaced`);
                }
            }
            await reset(); mutateFirstPost = async () => { chatRows = chatRows.slice(0, 2); };
            await enter();
            assert.equal(posts.length, 2, 'real 401 retry followed the ordinary service path');
            assert.ok(posts[0].includes(heading) && !posts[1].includes(heading), 'retry revalidates the per-person eligible snapshot');
            assert.equal(chatQueries.length, 3, 'retry uses a fresh candidate; an insufficient cohort skips reconfirmation');
            await reset(); const headersBefore = aiHeaders; beforeBudget = async () => false;
            await enter();
            assert.equal(posts.length + chatQueries.length + aiHeaders - headersBefore, 0, 'denied budget never calls Chat or AI');
        }

        // Live's last DB snapshot follows the last (confirming) Chat read of every attempt.
        // Each change below lands only during that confirming read, on Preview, the live tick
        // and the fresh attempt after a real 401 retry.
        const retry = async () => { mutateFirstPost = async () => {}; await tick(); };
        const hide = (visibility, curtain) => async () => {
            await db.run("UPDATE managed_streams SET kind = 'agent' WHERE id = ?", [slot]);
            await db.run("INSERT INTO agent_streams(managed_stream_id, task, visibility, curtain_up) VALUES (?, '{}'::jsonb, ?, ?)", [slot, visibility, curtain]);
        };
        const kill = () => db.run("INSERT INTO site_settings(key,value,type) VALUES ('ai_viewers_enabled','false','boolean')");
        const attempts = [['Preview', preview, 0], ['tick', tick, 0], ['retry', retry, 1]];
        for (const [name, enter, earlier] of attempts) {
            const confirmingRead = 2 * (earlier + 1);
            for (const [label, change, sends] of [
                // An opt-out still plans (unstyled) on Preview; the live tick's consent gate sends no plan.
                ['creator opt-out', optOut, name === 'Preview'], ['end', stop, false], ['replacement', supersede, false],
                ['private', hide('private', 0), false], ['unlisted', hide('unlisted', 0), false],
                ['curtain', hide('public', 1), false], ['global Kill', kill, false],
                ['unlisted slot', () => db.run('UPDATE managed_streams SET unlisted = true WHERE id = ?', [slot]), false],
            ]) {
                await reset();
                gateChat = async () => { if (chatQueries.length === confirmingRead) await change(); };
                await enter();
                const what = `${name}: ${label} during the confirming Chat read`;
                assert.equal(chatQueries.length, confirmingRead, what + ' was reached');
                if (earlier) assert.ok(posts[0].includes(heading), what + ': the first attempt was styled');
                if (sends) {
                    assert.equal(posts.length, earlier + 1, what + ' still plans');
                    assert.ok(!posts[earlier].includes(heading), what + ' sends no style');
                } else assert.equal(posts.length, earlier, what + ' sends no billable plan');
            }
            // Chat's answer is judged at dispatch: stale confirmation or a retained line that
            // expired while Live's last snapshot was read means unstyled.
            for (const [label, moved, rows] of [
                ['stale Chat confirmation', 5000, () => eligible()],
                ['expiry at dispatch', 1500, () => [row(3, 203, { auto_delete_at: new Date(Date.now() + 1000).toISOString() }), ...eligible().slice(1)]],
            ]) {
                await reset();
                chatRows = rows();
                const original = db.getCurrentViewerDirectorStream;
                let reads = 0;
                db.getCurrentViewerDirectorStream = async (...args) => {
                    const value = await original(...args);
                    if (++reads === 3 * (earlier + 1)) shift.wall = moved;
                    return value;
                };
                try { await enter(); } finally { db.getCurrentViewerDirectorStream = original; }
                assert.equal(posts.length, earlier + 1, `${name}: ${label} still plans`);
                if (earlier) assert.ok(posts[0].includes(heading), `${name}: ${label}: the first attempt was styled`);
                assert.ok(!posts[earlier].includes(heading), `${name}: ${label} sends no style`);
            }
            // The whole confirmation interval counts, starting before the confirming Chat read: Chat's
            // snapshot may be from the start of a slow read, so a read that alone outlasts the bound is
            // stale even when the final Live checks after it are instant. Both clocks move, as in a
            // real slow answer; a prompt read still styles.
            for (const [label, moved, styled] of [['slow confirming Chat read', 3000, false], ['prompt confirming Chat read', 1000, true]]) {
                await reset();
                const realPerf = performance.now;
                gateChat = async () => {
                    if (chatQueries.length !== confirmingRead) return;
                    shift.wall = shift.mono = moved;
                };
                await enter();
                assert.equal(performance.now, realPerf, 'performance clock restored');
                assert.equal(chatQueries.length, confirmingRead, `${name}: ${label} was reached`);
                assert.equal(posts.length, earlier + 1, `${name}: ${label} still plans`);
                if (earlier) assert.ok(posts[0].includes(heading), `${name}: ${label}: the first attempt was styled`);
                assert.equal(posts[earlier].includes(heading), styled, `${name}: ${label} ${styled ? 'styles' : 'sends no style'}`);
            }
        }

        await reset();
        gateChat = async () => {
            await db.run("INSERT INTO site_settings(key,value,type) VALUES ('ai_viewers_enabled','false','boolean')");
        };
        await preview();
        assert.equal(posts.length, 0, 'the final publication snapshot also fences a newly enabled global Kill');
        await reset();
        const original = db.getCurrentViewerDirectorStream;
        let reads = 0;
        db.getCurrentViewerDirectorStream = async (...args) => {
            const result = await original(...args);
            if (++reads === 2) engine._control(uid).paused = true;
            return result;
        };
        try { await tick(); assert.equal(posts.length, 0, 'Pause arriving during the final DB read still wins'); }
        finally { db.getCurrentViewerDirectorStream = original; }
        // The creator opts out while the live tick reads its snapshots: even where the snapshot only takes the style away,
        // the fence the run awaits last asks the tick's gate (consent among it), so the tick sends nothing at all.
        for (const at of [1, 2, 3]) {
            await reset();
            let seen = 0;
            db.getCurrentViewerDirectorStream = async (...args) => {
                if (++seen === at) await optOut();
                return await original(...args);
            };
            try { await tick(); } finally { db.getCurrentViewerDirectorStream = original; }
            assert.ok(seen >= at, `snapshot ${at} was read`);
            assert.equal(posts.length, 0, `an opt-out landing in the tick's snapshot ${at} sends no plan`);
        }

        // "Nothing leaves this computer" (main's local-only fence) is read after every read the style
        // preparation awaits, right before the POST: turned on during the confirming Chat read, the final
        // Live snapshot, or the first snapshot of an unstyled pass, the site's AI gets no plan at all.
        {
            const configNow = db.getChannelAiConfig;
            db.getChannelAiConfig = async (...args) => localOnlyOn
                ? { enabled: 1, use_shared_key: true, settings_json: JSON.stringify({ local_only: true }) } : configNow(...args);
            try {
                for (const [name, enter] of [['Preview', preview], ['tick', tick]]) {
                    await reset();
                    gateChat = async () => { if (chatQueries.length === 2) localOnlyOn = true; };
                    await enter();
                    assert.equal(chatQueries.length, 2, `${name}: the confirming read was reached`);
                    assert.equal(posts.length, 0, `${name}: switch on during the confirming Chat read sends nothing`);
                    // An opted-out channel gets no live tick at all (the consent gate), so the tick's unstyled pass is
                    // one with too few eligible viewers: plain after the second snapshot.
                    const unstyled = enter === preview ? ['unstyled pass', 1, optOut] : ['unstyled pass', 2, async () => { chatRows = []; }];
                    for (const [label, at, before] of [['final Live snapshot', 3, null], unstyled]) {
                        await reset();
                        if (before) await before();
                        const original = db.getCurrentViewerDirectorStream;
                        let reads = 0;
                        db.getCurrentViewerDirectorStream = async (...args) => {
                            const value = await original(...args);
                            if (++reads === at) localOnlyOn = true;
                            return value;
                        };
                        try { await enter(); } finally { db.getCurrentViewerDirectorStream = original; }
                        assert.ok(reads >= at, `${name}: ${label} was reached`);
                        assert.equal(posts.length, 0, `${name}: switch on during the ${label} sends nothing`);
                    }
                }
                await reset();
                await tick();
                assert.ok(posts.length === 1 && posts[0].includes(heading), 'switch off: the styled plan still goes out');
            } finally { db.getChannelAiConfig = configNow; }
        }

        await reset();
        let unlock, arrived;
        const blocked = new Promise(resolve => { unlock = resolve; });
        const reading = new Promise(resolve => { arrived = resolve; });
        gateChat = async () => { arrived(); await blocked; };
        const pending = tick();
        try {
            await Promise.race([reading, pending.then(() => assert.fail('tick reached no scoped Chat read'))]);
            engine.onChatEvent(sid, { username: 'ordinaryviewer', userId: 777, message: '@fixturebot are you still there?' });
        } finally { gateChat = null; unlock(); }
        await pending;
        assert.equal(posts.length, 1);
        assert.equal(planned(posts[0]).moment, null, 'the prior prompt is a fixed snapshot');
        assert.ok(!posts.some(text => text.includes('are you still there?')), "a viewer's words never leave in the director's context");
        assert.equal(worker.intents.length, 1, 'ordinary mention during the style await survives');
        assert.ok(schedules.includes(2500), 'unoffered hard intents pull the next pass earlier');
        await tick();
        assert.deepEqual(planned(posts[1]).moment, { source: 'chat', kind: 'mention', salience: null }, 'the next pass is woken by the mention');
        assert.equal(worker.intents.length, 0, 'only the tick that included the mention consumes it');
        // Main's AI refusal wait (#1715) and this dispatch-time style read, together.
        // A pass the style read withdraws (the stream ended during the scoped Chat read) sent nothing: AI did not refuse
        // it, so it starts no refusal wait and the streamer's next pass is not held back.
        await reset();
        gateChat = async () => { await stop(); };
        await tick();
        assert.equal(posts.length, 0, 'a stream that ended during the style read gets no plan');
        assert.equal(engine._refusal(worker).remainingMs(), 0, 'a withdrawn dispatch is not counted as AI refusing it');
        // Fitted to the highlight PR's dispatch hooks: a pass the style read withdraws (Live's director snapshot could
        // not be read) never left, so the mention it offered stays queued for the next pass instead of being consumed.
        await reset();
        {
            const original = db.getCurrentViewerDirectorStream;
            db.getCurrentViewerDirectorStream = async () => null;
            try {
                engine.onChatEvent(sid, { username: 'ordinaryviewer', userId: 779, message: '@fixturebot still on?' });
                await tick();
            } finally { db.getCurrentViewerDirectorStream = original; }
            assert.equal(posts.length, 0, 'an unconfirmed broadcast gets no plan');
            assert.equal(worker.intents.filter(i => !i.soft).length, 1, 'the withdrawn pass keeps the mention it offered');
            await tick();
            // The director answers it from the typed moment (main's #1568): a viewer's words never leave.
            assert.deepEqual(planned(posts[0]).moment, { source: 'chat', kind: 'mention', salience: null }, 'the next pass answers it');
            assert.ok(!posts[0].includes('still on?'), "a viewer's words never leave in the director's context");
        }
        // AI refuses the styled plan while a mention arrives during the style read: the mention stays queued, and the
        // early pass it asks for waits out AI's Retry-After instead of sending a new billable request 2.5 s later.
        await reset();
        refuseRun = true;
        gateChat = async () => {
            if (chatQueries.length === 1) engine.onChatEvent(sid, { username: 'ordinaryviewer', userId: 778, message: '@fixturebot one more?' });
        };
        await tick();
        assert.equal(posts.length, 1, 'the styled plan was sent once and refused');
        assert.equal(engine._refusal(worker).remainingMs() > 110_000, true, "AI's Retry-After 120 starts the wait");
        assert.equal(worker.intents.filter(i => !i.soft).length, 1, 'the mention is kept for after the wait');
        // (the mention itself arms main's 2.5 s nudge, which the wait then skips; the pass's own next tick is the last one)
        assert.ok(schedules.at(-1) > 110_000, `the early pass waits out the refusal (${schedules.join(', ')})`);
        await reset();

        console.log('viewer style wire: paid Preview/live parity, scope, publication/consent/budget/headers/Chat/retry and ordinary mentions');
    } finally {
        await new Promise(resolve => mock.close(resolve));
    }
})().catch(err => { console.error(err); process.exitCode = 1; });
