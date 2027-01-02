/**
 * "Remove what's already there" beside the AI Moments switch also takes the AI's write-up out of the person's
 * after-show reports (/api/clips/my-stream/ai-removal, server/recap/recap.js dropAiWriteup):
 *   - only reports of the caller's own streams whose write-up the AI made; each stays, with the stats write-up, and
 *     leaves AI Moments (ai = 0); another streamer's and a stats-only one are not touched;
 *   - a report stored by an older release, without some parts, is changed too;
 *   - twice is harmless; Media away still leaves the reports done; reports that cannot be read are an error, never
 *     "nothing to remove";
 *   - a report being rebuilt while the button runs does not get the AI's write-up back, and an account erase that
 *     rewrites the report at the same time does not put it back either;
 *   - the chat announcement of a report sends it as stored right then: AI words removed while it waited stay out,
 *     while it asked who may read it and while it asked Media which clips are still public;
 *   - nor is a report whose recording stopped being public (or whose audience cannot be read) while Media was asked.
 *
 *   node test/ai-recap-removal.test.js
 */
'use strict';
const assert = require('assert');
const http = require('http');

process.env.NODE_ENV = 'test';
delete process.env.AI_SERVICE;
const quiet = console.log;
console.log = (...a) => { if (!/^\[/.test(String(a[0]))) quiet(...a); };
console.warn = () => {};
console.error = () => {};

const AI_WRITE = { headline: 'What a night: carol and the 40 lines', summary: 'The AI says chat was loud.', moment: 'The drop', tags: ['loud'], grade: 'A' };
const report = (id, uid, name, { ai = true, old = false } = {}) => {
    const r = {
        stream: { id, title: `Stream ${id}`, duration_seconds: 1800, peak_viewers: 7 },
        streamer: { id: uid, username: name, display_name: name },
        write: ai ? AI_WRITE : { headline: `${name} went 30m on "Stream ${id}"`, summary: 'stats', moment: '', tags: [], grade: 'B' },
        ai, generated_at: '2026-12-01T00:00:00.000Z',
    };
    if (!old) Object.assign(r, { chat: { messages: 40, chatters: 3, top: [], busiest_n: 12 }, love: { follows: 1, tips: 0 }, clips: [], takes: [] });
    return r;
};

let failures = 0;
let reset = async () => {};
async function check(name, fn) {
    await reset();
    try { await fn(); quiet('  ✓', name); }
    catch (e) { failures++; quiet('  ✗', name, '\n     ', e.stack.split('\n').slice(0, 3).join('\n      ')); }
}

(async () => {
    const db = require('../server/db/database');
    await db.initDb();
    const raw = db.getDb();

    const auth = require('../server/auth/auth');
    const signIn = async (req) => {
        const id = Number(req.headers['x-test-user'] || 0);
        const u = id ? await db.getUserById(id) : null;
        if (u) { req.user = u; req.authSource = 'network'; }
        return u;
    };
    auth.requireAuth = async (req, res, next) => ((await signIn(req)) ? next() : res.status(401).json({ error: 'Authentication required' }));
    auth.optionalAuth = async (req, res, next) => { await signIn(req); next(); };

    const addUser = (id, username) => raw.prepare(
        `INSERT INTO users (id, username, display_name, email, password_hash, role, created_at) OVERRIDING SYSTEM VALUE
         VALUES (?, ?, ?, ?, 'x', 'streamer', '2025-01-01 00:00:00')`).run(id, username, username, `${username}@x`);
    await addUser(3, 'alice');
    await addUser(4, 'bob');
    await db.ensureChannel(3);
    await db.ensureChannel(4);

    // Media: no clips, or away.
    let mediaDown = false, slowMedia = null, listed = [], askedClips = null;
    const media = require('../server/media-client');
    media.listClips = async () => {
        if (askedClips) askedClips();
        if (slowMedia) await slowMedia;
        if (mediaDown) throw new media.MediaApiError('down', 0, null);
        return { clips: listed, total: listed.length };
    };
    media.listVods = async () => ({ vods: [] });
    media.getVod = async () => { throw new media.MediaApiError('stubbed', 0, null); };
    media.request = async () => { throw new media.MediaApiError('stubbed', 0, null); };
    // Chat's numbers and the model, for a real rebuild.
    const chatReads = require('../server/chat/chat-reads');
    chatReads.streamStats = async () => ({ messages: 40, chatters: 3, sounds: 0 });
    chatReads.topChatters = async () => [];
    const llm = require('../server/ai/llm');
    llm.isEnabled = () => true;
    llm.withinBudget = () => true;
    let hold = null;
    require('../server/ai/ai-service').structured = async () => { if (hold) await hold; return { ...AI_WRITE }; };

    const recap = require('../server/recap/recap');
    const removal = require('../server/media-proxy/ai-clip-removal');
    const realIds = recap.aiRecapIds;

    // Alice: AI reports 100 and 103 (103 stored by an older release), a stats one 102. Bob: an AI report 101.
    const SEED = [[100, 3, 'alice', {}], [101, 4, 'bob', {}], [102, 3, 'alice', { ai: false }], [103, 3, 'alice', { old: true }]];
    reset = async () => {
        mediaDown = false; slowMedia = null; listed = []; askedClips = null; hold = null; recap.aiRecapIds = realIds;
        removal._runs.clear();
        await raw.prepare('DELETE FROM stream_recaps').run();
        for (const [id, uid, name, o] of SEED) {
            await raw.prepare('INSERT INTO stream_recaps (stream_id, user_id, json, ai) VALUES (?, ?, ?, ?)')
                .run(id, uid, JSON.stringify(report(id, uid, name, o)), o.ai === false ? 0 : 1);
        }
    };
    const row = async (id) => {
        const r = await raw.prepare('SELECT json, ai FROM stream_recaps WHERE stream_id = ?').get(id);
        return r && { ai: Number(r.ai), j: JSON.parse(r.json) };
    };

    const express = require('express');
    const app = express();
    app.use(express.json());
    app.use('/api/clips', require('../server/media-proxy/clips'));
    const server = http.createServer(app).listen(0);
    if (!server.listening) await new Promise((r) => server.once('listening', r));
    function call(method, p, user, headers = {}) {
        return new Promise((resolve, reject) => {
            const h = { ...headers };
            if (user) h['x-test-user'] = String(user);
            const req = http.request({ port: server.address().port, path: p, method, headers: h }, (res) => {
                let text = '';
                res.on('data', (c) => { text += c; });
                res.on('end', () => { let json = null; try { json = JSON.parse(text); } catch { /* */ } resolve({ status: res.statusCode, json }); });
            });
            req.on('error', reject);
            req.end();
        });
    }
    const URL = '/api/clips/my-stream/ai-removal';
    const finish = async (user) => { const r = removal.current(user); if (r) await r.promise; return (await call('GET', URL, user)).json.run; };

    quiet('Remove what is already there: the AI write-up of after-show reports');

    await check('it says how many reports first', async () => {
        const r = await call('GET', `${URL}?count=1`, 3);
        assert.strictEqual(r.status, 200);
        assert.strictEqual(r.json.recaps, 2, 'reports 100 and 103');
        assert.strictEqual(r.json.count, 0, 'no AI clips');
        assert.strictEqual((await row(100)).ai, 1, 'counting changes nothing');
    });

    await check('my AI-written reports keep their stats and lose the AI words; nothing else changes', async () => {
        const before101 = await row(101), before102 = await row(102);
        assert.strictEqual((await call('POST', URL, 3, { 'X-OV-Expected-Account': '3' })).status, 202);
        const run = await finish(3);
        assert.strictEqual(run.state, 'done');
        assert.deepStrictEqual(run.recaps, { total: 2, removed: 2, failed: 0, error: false });
        for (const id of [100, 103]) {
            const { ai, j } = await row(id);
            assert.strictEqual(ai, 0, `report ${id} leaves AI Moments`);
            assert.strictEqual(j.ai, false);
            assert.ok(!JSON.stringify(j.write).includes('What a night'), `report ${id}: no AI words left`);
            assert.ok(/^alice went 30m on "Stream \d+"$/.test(j.write.headline), j.write.headline);
            assert.strictEqual(j.stream.peak_viewers, 7, 'the stats stay');
            assert.ok(j.ai_removed_at);
        }
        assert.deepStrictEqual(await row(101), before101, "Bob's report is not touched");
        assert.deepStrictEqual(await row(102), before102, 'a stats-only report is not touched');
        assert.strictEqual((await call('GET', `${URL}?count=1`, 3)).json.recaps, 0);
        const page = await recap.getRecap(100);
        assert.strictEqual(page.ai, false, 'the report page reads the stats write-up');
    });

    await check('twice is harmless: two presses at once make one run, again changes nothing', async () => {
        let letGo; slowMedia = new Promise((r) => { letGo = r; });
        const [a, b] = await Promise.all([call('POST', URL, 3), call('POST', URL, 3)]);
        slowMedia = null; letGo();
        assert.deepStrictEqual([a.json.started, b.json.started].sort(), [false, true], 'one run');
        const first = await finish(3);
        assert.strictEqual(first.recaps.removed, 2);
        const after = await row(100);
        await call('POST', URL, 3);
        const again = await finish(3);
        assert.deepStrictEqual(again.recaps, { total: 0, removed: 0, failed: 0, error: false });
        assert.deepStrictEqual(await row(100), after);
    });

    await check('Media away fails the run, but the reports are done', async () => {
        mediaDown = true;
        await call('POST', URL, 3);
        const run = await finish(3);
        assert.strictEqual(run.state, 'failed');
        assert.strictEqual(run.recaps.removed, 2);
        assert.strictEqual((await row(100)).ai, 0);
    });

    await check('reports that cannot be read are an error, never "nothing to remove"', async () => {
        recap.aiRecapIds = async () => { throw new Error('connection reset'); };
        const count = await call('GET', `${URL}?count=1`, 3);
        assert.strictEqual(count.status, 502);
        assert.strictEqual(count.json.recaps, undefined);
        await call('POST', URL, 3);
        const run = await finish(3);
        assert.strictEqual(run.state, 'failed');
        assert.ok(/reports/.test(run.error), run.error);
        assert.strictEqual(run.recaps.error, true);
    });

    await check('a report being rebuilt while the button runs does not get the AI words back', async () => {
        const ch = await db.getChannelByUserId(3);
        const sid = Number((await db.createStream({ user_id: 3, channel_id: ch.id, title: 'Late night', protocol: 'rtmp' })).lastInsertRowid);
        await raw.prepare("UPDATE streams SET started_at = to_char((now() AT TIME ZONE 'UTC') - interval '1 hour', 'YYYY-MM-DD HH24:MI:SS') WHERE id = ?").run(sid);
        await db.endStream(sid);
        const built = await recap.buildRecap(sid);
        assert.ok(built && built.ai === true, 'the AI wrote it');
        let letGo; hold = new Promise((r) => { letGo = r; });
        const rebuild = recap.buildRecap(sid);           // regenerate: the AI call is on its way
        await new Promise((r) => setTimeout(r, 50));
        await call('POST', URL, 3);
        await finish(3);
        assert.strictEqual((await row(sid)).ai, 0, 'removed');
        letGo();
        const out = await rebuild;
        const { ai, j } = await row(sid);
        assert.strictEqual(ai, 0, 'the late AI answer is not stored as an AI report');
        assert.strictEqual(j.ai, false);
        assert.ok(!JSON.stringify(j.write).includes('What a night'));
        assert.strictEqual(out.ai, false);
        hold = null;
        const later = await recap.buildRecap(sid);   // a rebuild asked for after the removal is a new one
        assert.strictEqual(later.ai, true);
    });

    await check('an erase that rewrites the report meanwhile neither puts the AI words back nor keeps the person', async () => {
        await addUser(6, 'dave');
        const j = report(100, 3, 'alice');
        j.chat.top = [{ user_id: 6, username: 'dave', display_name: 'Dave', n: 30 }];
        j.write = { ...AI_WRITE, headline: 'Dave carried the night' };
        await raw.prepare('UPDATE stream_recaps SET json = ? WHERE stream_id = 100').run(JSON.stringify(j));
        // The erase has read the report; the button's write lands right before the erase writes it back.
        const prepare = raw.prepare;
        let between = false;
        raw.prepare = function (sql, ...rest) {
            const st = prepare.call(this, sql, ...rest);
            if (between || !/^UPDATE stream_recaps SET json = \?/.test(sql)) return st;
            between = true;
            return { ...st, run: async (...args) => { assert.strictEqual(await recap.dropAiWriteup(100, 3), 'removed'); return st.run(...args); } };
        };
        try { await require('../server/auth/account-data').eraseUsers(raw, [6]); } finally { raw.prepare = prepare; }
        assert.ok(between, 'the erase rewrote the report');
        const { ai, j: after } = await row(100);
        assert.strictEqual(ai, 0);
        assert.strictEqual(after.ai, false);
        assert.ok(!JSON.stringify(after).includes('carried the night'), 'the AI words stay out');
        assert.ok(!/dave/i.test(JSON.stringify(after)), 'and the erased person is named nowhere');
    });

    await check('the chat announcement sends the report as stored then, not the AI words removed while it waited', async () => {
        const ch = await db.getChannelByUserId(3);
        const sid = Number((await db.createStream({ user_id: 3, channel_id: ch.id, title: 'Told late', protocol: 'rtmp' })).lastInsertRowid);
        await raw.prepare("UPDATE streams SET started_at = to_char((now() AT TIME ZONE 'UTC') - interval '1 hour', 'YYYY-MM-DD HH24:MI:SS') WHERE id = ?").run(sid);
        await db.endStream(sid);
        const hidden = require('../server/media-proxy/hidden-streams'), vis = require('../server/rundown/visibility'), delivery = require('../server/chat/chat-delivery');
        const saved = [hidden.forUser, vis.effective, delivery.event];
        let letGo; const slow = new Promise((r) => { letGo = r; });
        hidden.forUser = async () => { await slow; return { hidden: new Set(), audiences: new Map(), complete: true }; };
        vis.effective = async () => ({ audience: 'public', vod: 'public' });
        const sent = [];
        delivery.event = async (_to, frame) => { sent.push(frame.message); return { ok: true }; };
        try {
            // As the job does: build, then announce the report it built; Media is slow to say who may read it.
            const built = await recap.buildRecap(sid);
            assert.strictEqual(built.ai, true);
            const told = recap.announce(built);
            await new Promise((r) => setImmediate(r));
            assert.strictEqual(await recap.dropAiWriteup(sid, 3), 'removed', 'the streamer presses the button meanwhile');
            letGo();
            assert.strictEqual(await told, true, 'the report is still announced');
            assert.strictEqual(sent.length, 1);
            assert.ok(!sent[0].includes('What a night'), `chat gets no AI words: ${sent[0]}`);
            assert.ok(sent[0].includes('alice went 1h 0m on "Told late"'), sent[0]);
            // A report gone by the time of the send is not announced at all.
            await raw.prepare('DELETE FROM stream_recaps WHERE stream_id = ?').run(sid);
            assert.strictEqual(await recap.announce(built), false);
            assert.strictEqual(sent.length, 1, 'nothing more sent');
        } finally { [hidden.forUser, vis.effective, delivery.event] = saved; }
    });

    await check('remove-during-clips: AI words removed while Media is asked which clips are public do not reach chat', async () => {
        const ch = await db.getChannelByUserId(3);
        const hidden = require('../server/media-proxy/hidden-streams'), vis = require('../server/rundown/visibility'), delivery = require('../server/chat/chat-delivery');
        const saved = [hidden.forUser, vis.effective, delivery.event];
        hidden.forUser = async () => ({ hidden: new Set(), audiences: new Map(), complete: true });
        vis.effective = async () => ({ audience: 'public', vod: 'public' });
        const sent = [];
        delivery.event = async (_to, frame) => { sent.push(frame.message); return { ok: true }; };
        // An ended stream whose stored AI report names its one clip, which Media still lists as public.
        const aiReport = async (title) => {
            const sid = Number((await db.createStream({ user_id: 3, channel_id: ch.id, title, protocol: 'rtmp' })).lastInsertRowid);
            await raw.prepare("UPDATE streams SET started_at = to_char((now() AT TIME ZONE 'UTC') - interval '1 hour', 'YYYY-MM-DD HH24:MI:SS') WHERE id = ?").run(sid);
            await db.endStream(sid);
            const j = report(sid, 3, 'alice');
            j.stream.title = title;
            j.clips = [{ id: 9000 + sid, title: 'Big Win' }];
            j.write = { ...AI_WRITE, headline: 'Big Win stole the show' };
            await raw.prepare('INSERT INTO stream_recaps (stream_id, user_id, json, ai) VALUES (?, ?, ?, 1)').run(sid, 3, JSON.stringify(j));
            listed = [{ id: 9000 + sid, title: 'Big Win', visibility: 'public' }];
            return j;
        };
        try {
            const j = await aiReport('Clip night');
            const sid = j.stream.id;
            let letGo; slowMedia = new Promise((r) => { letGo = r; });
            let asked; const clipsAsked = new Promise((r) => { asked = r; });
            askedClips = () => { askedClips = null; asked(); };
            const told = recap.announce(j);
            await clipsAsked;                      // announce is waiting on Media's clip list now
            assert.strictEqual(await recap.dropAiWriteup(sid, 3), 'removed', 'the streamer presses the button meanwhile');
            slowMedia = null; letGo();
            assert.strictEqual(await told, true, 'the report is still announced');
            assert.strictEqual(sent.length, 1, 'once');
            assert.ok(!sent[0].includes('stole the show'), `chat gets no AI headline: ${sent[0]}`);
            assert.ok(sent[0].includes('alice went 30m on "Clip night"'), sent[0]);

            // No removal: the AI headline (its clip still public) is sent, once.
            sent.length = 0;
            const k = await aiReport('Kept night');
            assert.strictEqual(await recap.announce(k), true);
            assert.strictEqual(sent.length, 1, 'once');
            assert.ok(sent[0].includes('Big Win stole the show'), sent[0]);
        } finally { [hidden.forUser, vis.effective, delivery.event] = saved; }
    });

    await check('private-during-clips: a recording made private while Media is asked which clips are public is not announced', async () => {
        const ch = await db.getChannelByUserId(3);
        const hidden = require('../server/media-proxy/hidden-streams'), vis = require('../server/rundown/visibility'), delivery = require('../server/chat/chat-delivery');
        const saved = [hidden.forUser, vis.effective, delivery.event];
        hidden.forUser = async () => ({ hidden: new Set(), audiences: new Map(), complete: true });
        let audience = 'public';
        vis.effective = async () => (audience == null ? null : { audience, vod: audience });
        const sent = [];
        delivery.event = async (_to, frame) => { sent.push(frame.message); return { ok: true }; };
        const aiReport = async (title) => {
            const sid = Number((await db.createStream({ user_id: 3, channel_id: ch.id, title, protocol: 'rtmp' })).lastInsertRowid);
            await raw.prepare("UPDATE streams SET started_at = to_char((now() AT TIME ZONE 'UTC') - interval '1 hour', 'YYYY-MM-DD HH24:MI:SS') WHERE id = ?").run(sid);
            await db.endStream(sid);
            const j = report(sid, 3, 'alice');
            j.stream.title = title;
            j.clips = [{ id: 9000 + sid, title: 'Big Win' }];
            j.write = { ...AI_WRITE, headline: 'Big Win stole the show' };
            await raw.prepare('INSERT INTO stream_recaps (stream_id, user_id, json, ai) VALUES (?, ?, ?, 1)').run(sid, 3, JSON.stringify(j));
            listed = [...listed, { id: 9000 + sid, title: 'Big Win', visibility: 'public' }];   // every earlier one stays public
            return j;
        };
        const told = async (sid) => (await raw.prepare('SELECT announced_at FROM stream_recaps WHERE stream_id = ?').get(sid)).announced_at;
        const whileClipsAsked = async (j, change) => {
            let letGo; slowMedia = new Promise((r) => { letGo = r; });
            let asked; const clipsAsked = new Promise((r) => { asked = r; });
            askedClips = () => { askedClips = null; asked(); };
            const out = recap.announce(j);
            await clipsAsked;                      // announce is waiting on Media's clip list now
            change();
            slowMedia = null; letGo();
            return await out;
        };
        listed = [];
        try {
            // Public when announce starts, Only me while the clips are asked; Big Win stays public, the report unchanged.
            const j = await aiReport('Went private');
            const before = (await raw.prepare('SELECT json FROM stream_recaps WHERE stream_id = ?').get(j.stream.id)).json;
            assert.strictEqual(await whileClipsAsked(j, () => { audience = 'private'; }), false, 'not announced');
            assert.deepStrictEqual(sent, [], `nothing reaches chat: ${sent[0]}`);
            assert.strictEqual(await told(j.stream.id), null, 'not marked told: asked again next tick');
            assert.strictEqual((await raw.prepare('SELECT json FROM stream_recaps WHERE stream_id = ?').get(j.stream.id)).json, before, 'the report itself did not change');

            // An audience that cannot be read after the clips: not sent either.
            audience = 'public';
            const u = await aiReport('Went unknown');
            assert.strictEqual(await whileClipsAsked(u, () => { audience = null; }), false, 'not announced');
            assert.deepStrictEqual(sent, [], `nothing reaches chat: ${sent[0]}`);
            assert.strictEqual(await told(u.stream.id), null);

            // Public again at the next tick: announced once.
            audience = 'public';
            assert.strictEqual(await recap.announce(j), true);
            assert.deepStrictEqual(sent, [`📋 After-show report for "Went private" is in — grade A: Big Win stole the show. Read it: /recap/${j.stream.id}`]);

            // Public throughout, the clip still public: one send.
            sent.length = 0;
            const k = await aiReport('Stayed public');
            assert.strictEqual(await whileClipsAsked(k, () => {}), true);
            assert.strictEqual(sent.length, 1, 'once');
            assert.ok(sent[0].includes('Big Win stole the show'), sent[0]);
        } finally { [hidden.forUser, vis.effective, delivery.event] = saved; audience = 'public'; slowMedia = null; askedClips = null; }
    });

    await check('clips-unknown: Media failing on the clip list leaves the announcement for the next tick, not a reworded headline sent once', async () => {
        const ch = await db.getChannelByUserId(3);
        const hidden = require('../server/media-proxy/hidden-streams'), vis = require('../server/rundown/visibility'), delivery = require('../server/chat/chat-delivery');
        const saved = [hidden.forUser, vis.effective, delivery.event];
        hidden.forUser = async () => ({ hidden: new Set(), audiences: new Map(), complete: true });
        vis.effective = async () => ({ audience: 'public', vod: 'public' });
        const sent = [];
        delivery.event = async (_to, frame) => { sent.push(frame.message); return { ok: true }; };
        const stored = async (title, ai) => {
            const sid = Number((await db.createStream({ user_id: 3, channel_id: ch.id, title, protocol: 'rtmp' })).lastInsertRowid);
            await raw.prepare("UPDATE streams SET started_at = to_char((now() AT TIME ZONE 'UTC') - interval '1 hour', 'YYYY-MM-DD HH24:MI:SS') WHERE id = ?").run(sid);
            await db.endStream(sid);
            const j = report(sid, 3, 'alice', { ai });
            j.stream.title = title;
            j.clips = [{ id: 9000 + sid, title: 'Big Win' }];
            if (ai) j.write = { ...AI_WRITE, headline: 'Big Win stole the show' };
            await raw.prepare('INSERT INTO stream_recaps (stream_id, user_id, json, ai) VALUES (?, ?, ?, ?)').run(sid, 3, JSON.stringify(j), ai ? 1 : 0);
            listed = [{ id: 9000 + sid, title: 'Big Win', visibility: 'public' }];
            return j;
        };
        const told = async (sid) => (await raw.prepare('SELECT announced_at FROM stream_recaps WHERE stream_id = ?').get(sid)).announced_at;
        try {
            // An AI headline naming a clip Media still lists as public, while Media answers the clip list with an error.
            const j = await stored('Clip night', true);
            mediaDown = true;
            assert.strictEqual(await recap.announce(j), false, 'not announced while Media cannot say which clips are public');
            assert.deepStrictEqual(sent, [], `nothing reaches chat: ${sent[0]}`);
            assert.strictEqual(await told(j.stream.id), null, 'not marked told: the next tick tries again');
            // Media answers again: the headline as written, once.
            mediaDown = false;
            assert.strictEqual(await recap.announce(j), true);
            assert.deepStrictEqual(sent, [`📋 After-show report for "Clip night" is in — grade A: Big Win stole the show. Read it: /recap/${j.stream.id}`]);

            // A stats headline names no clip: Media failing does not hold it up.
            sent.length = 0;
            const t = await stored('Stats night', false);
            mediaDown = true;
            assert.strictEqual(await recap.announce(t), true, 'a headline that names no clip is announced');
            assert.strictEqual(sent.length, 1);
            assert.ok(sent[0].includes(`alice went 30m on "Stream ${t.stream.id}"`), sent[0]);
        } finally { [hidden.forUser, vis.effective, delivery.event] = saved; mediaDown = false; }
    });

    server.close();
    quiet(failures ? `\n${failures} failed` : '\nAll passed');
    process.exit(failures ? 1 : 0);
})().catch((e) => { quiet(e); process.exit(1); });
