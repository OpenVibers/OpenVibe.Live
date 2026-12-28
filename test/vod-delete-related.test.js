/**
 * Deleting a video takes what came from it, if you want (12-12, the owner: "When deleting a VOD, it should check for any
 * related clips, AI analysis, transcripts, timelines, thumbnails, pastes, feed, etc related to that VOD and then ask the
 * user with a list of related stuff they can additionally delete along with it").
 *
 * GET /api/vods/:id/related counts the clips the streamer and the AI made from it (other people's stay theirs) and the
 * stream's AI moments (only when this is the stream's only recording); DELETE /api/vods/:id { with } deletes those too
 * and answers what went. Without `with`, the delete is what it was. The dashboard and Go live ask with the sheet.
 *
 *   node test/vod-delete-related.test.js
 */
'use strict';
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-vod-del-'));
process.env.DATA_DIR = tmp;
process.env.NODE_ENV = 'test';
const quiet = console.log;
console.log = (...a) => { if (!/^\[/.test(String(a[0]))) quiet(...a); };
console.warn = () => {};

let failures = 0;
async function check(name, fn) {
    try { await fn(); quiet('  ✓', name); } catch (e) { failures++; quiet('  ✗', name, '\n     ', e.stack || e.message); }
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

    const addUser = (id, username, role) => raw.prepare(
        `INSERT INTO users (id, username, display_name, email, password_hash, role, created_at) OVERRIDING SYSTEM VALUE
         VALUES (?, ?, ?, ?, 'x', ?, '2025-01-01 00:00:00')`).run(id, username, username, `${username}@x`, role);
    await addUser(3, 'alice', 'streamer');
    await addUser(7, 'bob', 'streamer');
    await db.ensureChannel(3);
    const chan = await db.getChannelByUserId(3);
    const streamOne = Number((await db.createStream({ user_id: 3, channel_id: chan.id, title: 'one part', protocol: 'webrtc' })).lastInsertRowid);
    const streamTwo = Number((await db.createStream({ user_id: 3, channel_id: chan.id, title: 'two parts', protocol: 'webrtc' })).lastInsertRowid);
    await raw.prepare('UPDATE streams SET is_live = 0 WHERE id IN (?, ?)').run(streamOne, streamTwo);
    let at = 0;
    for (const s of [streamOne, streamOne, streamOne, streamTwo]) await raw.prepare("INSERT INTO stream_memories (stream_id, user_id, offset_seconds, description) VALUES (?, 3, ?, 'a moment')").run(s, at += 30);

    const media = require('../server/media-client');
    const VODS = {
        500: { id: 500, user_id: 3, stream_id: streamOne, title: 'The big one', visibility: 'public', is_public: 1, status: 'ready' },
        501: { id: 501, user_id: 3, stream_id: streamTwo, title: 'Part 1', visibility: 'public', is_public: 1, status: 'ready' },
        502: { id: 502, user_id: 3, stream_id: streamTwo, title: 'Part 2', visibility: 'public', is_public: 1, status: 'ready', later_part: true },
        503: { id: 503, user_id: 3, stream_id: null, title: 'Plain', visibility: 'public', is_public: 1, status: 'ready' },
    };
    const CLIPS = {
        900: { id: 900, vod_id: 500, stream_id: streamOne, user_id: 3, auto_generated: 0 },   // alice's own
        901: { id: 901, vod_id: 500, stream_id: streamOne, user_id: 3, auto_generated: 1 },   // the AI's
        902: { id: 902, vod_id: 500, stream_id: streamOne, user_id: 7, auto_generated: 0 },   // bob's: stays his
    };
    const missing = (what) => new media.MediaApiError(`${what} not found`, 404, { error: `${what} not found` });
    media.getVod = async (id) => { const v = VODS[Number(id)]; if (!v) throw missing('VOD'); return { ...v }; };
    media.deleteVod = async (id) => { delete VODS[Number(id)]; };
    const deletedClips = [];
    media.deleteClip = async (id) => { deletedClips.push(Number(id)); delete CLIPS[Number(id)]; };
    // As Media lists them: a recording's later parts, and one still being made, only when asked for.
    const on = (x) => ['1', 'true'].includes(String(x || ''));
    media.listVods = async (q) => ({ vods: Object.values(VODS).filter((v) => q.stream_id && v.stream_id === Number(q.stream_id)
        && (!v.later_part || on(q.include_parts)) && (v.status !== 'recording' || on(q.include_recording))) });
    media.listClips = async (q) => ({ clips: Object.values(CLIPS).filter((c) => (q.vod_id && c.vod_id === Number(q.vod_id)) || (q.stream_id && c.stream_id === Number(q.stream_id))) });
    require('../server/comments-client').hideThreadOf = () => Promise.resolve();
    // Community: alice's pastes from streamOne, one from another stream and one of bob's (an older Community ignoring the
    // filter answers all of them: Live keeps only the right ones).
    const pastesClient = require('../server/pastes-client');
    const PASTES = [
        { slug: 'p1', owner_subject: 'usr_alice', stream_ref: { service: 'live', type: 'stream', id: String(streamOne) } },
        { slug: 'p2', owner_subject: 'usr_alice', stream_ref: { service: 'live', type: 'stream', id: String(streamOne) } },
        { slug: 'p3', owner_subject: 'usr_alice', stream_ref: { service: 'live', type: 'stream', id: '999' } },
        { slug: 'p4', owner_subject: 'usr_bob', stream_ref: { service: 'live', type: 'stream', id: String(streamOne) } },
    ];
    const pasteDeletes = [];
    pastesClient.subjectForLiveUser = async (id) => (Number(id) === 3 ? 'usr_alice' : Number(id) === 7 ? 'usr_bob' : null);
    pastesClient.request = async (method, p, opts = {}) => {
        if (method === 'GET') return { pastes: PASTES.slice() };
        if (method === 'DELETE') { assert.strictEqual(opts.act.liveUserId, 3, 'deleted as the streamer'); pasteDeletes.push(p.slice(1)); return {}; }
        throw new Error('unexpected ' + method);
    };
    require('../server/events/search-media-documents').touchLater = () => {};

    const express = require('express');
    const app = express();
    app.use(express.json());
    app.use('/api/vods', require('../server/media-proxy/vods'));
    const server = http.createServer(app).listen(0);
    if (!server.listening) await new Promise((r) => server.once('listening', r));
    const call = (method, p, user, body) => new Promise((resolve, reject) => {
        const data = body ? JSON.stringify(body) : null;
        const headers = { 'content-type': 'application/json' };
        if (data) headers['content-length'] = Buffer.byteLength(data);
        if (user) headers['x-test-user'] = String(user);
        const req = http.request({ port: server.address().port, path: p, method, headers }, (res) => {
            let text = '';
            res.on('data', (c) => { text += c; });
            res.on('end', () => { let json = null; try { json = JSON.parse(text); } catch { /* */ } resolve({ status: res.statusCode, json, text }); });
        });
        req.on('error', reject);
        if (data) req.write(data);
        req.end();
    });
    const moments = async (s) => Number((await raw.prepare('SELECT COUNT(*) AS n FROM stream_memories WHERE stream_id = ?').get(s)).n);

    try {
        await check('the sheet\'s counts: the streamer\'s and the AI\'s clips, other people\'s apart, the stream\'s moments', async () => {
            const r = await call('GET', '/api/vods/500/related', 3);
            assert.strictEqual(r.status, 200, r.text);
            assert.deepStrictEqual(r.json.clips, { yours: 2, others: 1, unnamed: 0 });
            assert.strictEqual(r.json.moments, 3);
            assert.strictEqual(r.json.pastes, 2, 'her pastes from that stream only, whatever Community answers');
            assert.strictEqual(r.json.title, 'The big one');
            assert.strictEqual(r.json.goes_with_it.comments, true);
            assert.strictEqual((await call('GET', '/api/vods/500/related', 7)).status, 403, 'someone else\'s video: not theirs to count');
        });

        await check('one recording of a stream with two keeps the stream\'s moments out of it', async () => {
            const r = await call('GET', '/api/vods/501/related', 3);
            assert.strictEqual(r.json.moments, 0);
            assert.strictEqual(r.json.pastes, 0, 'nor its pastes');
        });

        await check('one part of a stream takes only the clips made from it, never the other part\'s', async () => {
            Object.assign(CLIPS, {
                910: { id: 910, vod_id: 501, stream_id: streamTwo, user_id: 3, auto_generated: 0 },
                911: { id: 911, vod_id: 502, stream_id: streamTwo, user_id: 3, auto_generated: 0 },   // hers, from part 2
                912: { id: 912, vod_id: 502, stream_id: streamTwo, user_id: 3, auto_generated: 1 },   // the AI's, from part 2
                913: { id: 913, vod_id: 502, stream_id: streamTwo, user_id: 7, auto_generated: 0 },
                914: { id: 914, vod_id: null, stream_id: streamTwo, user_id: 3, auto_generated: 0 },  // names no recording: the stream's
            });
            // 914 names no recording and the stream has another: it stays, and the sheet is told how many do.
            assert.deepStrictEqual((await call('GET', '/api/vods/501/related', 3)).json.clips, { yours: 1, others: 0, unnamed: 1 });
            const { listVods } = media;
            media.listVods = async () => { throw new media.MediaApiError('Media is away', 503, {}); };
            const unsure = [(await call('GET', '/api/vods/501/related', 3)).json];
            media.listVods = async () => ({ vods: [] });
            unsure.push((await call('GET', '/api/vods/501/related', 3)).json);
            media.listVods = listVods;
            VODS[502].status = 'recording';   // part 2 is still being made
            unsure.push((await call('GET', '/api/vods/501/related', 3)).json);
            VODS[502].status = 'ready';
            for (const r of unsure) assert.deepStrictEqual([r.clips, r.moments], [{ yours: 1, others: 0, unnamed: 1 }, 0], 'not surely the only part: what is the stream\'s stays');
            const r = await call('DELETE', '/api/vods/501', 3, { with: ['clips', 'moments', 'pastes'] });
            assert.deepStrictEqual([r.json.removed, deletedClips.splice(0)], [{ clips: 1 }, [910]], r.text);
            assert.ok(CLIPS[911] && CLIPS[912] && CLIPS[913] && CLIPS[914]);
            assert.strictEqual(await moments(streamTwo), 1);
            // Part 2 is the stream's only recording now, so what names no recording is its own too.
            assert.deepStrictEqual((await call('GET', '/api/vods/502/related', 3)).json.clips, { yours: 3, others: 1, unnamed: 0 });
        });

        await check('deleted with what came from it: its clips and moments go, other people\'s clips stay', async () => {
            const r = await call('DELETE', '/api/vods/500', 3, { with: ['clips', 'moments', 'pastes'] });
            assert.strictEqual(r.status, 200, r.text);
            assert.deepStrictEqual(r.json.removed, { clips: 2, pastes: 2, moments: 3 });
            assert.deepStrictEqual(pasteDeletes.sort(), ['p1', 'p2']);
            assert.deepStrictEqual(deletedClips.sort(), [900, 901]);
            assert.ok(CLIPS[902], 'bob\'s clip stays');
            assert.strictEqual(await moments(streamOne), 0);
            assert.ok(!VODS[500]);
        });

        await check('without `with`, the delete is what it was', async () => {
            const before = deletedClips.length;
            const r = await call('DELETE', '/api/vods/503', 3);
            assert.strictEqual(r.status, 200, r.text);
            assert.deepStrictEqual(r.json.removed, {});
            assert.strictEqual(deletedClips.length, before);
            assert.strictEqual(await moments(streamTwo), 1, 'another stream\'s moments untouched');
        });

        await check('what the sheet said stays, stays: Media away for the sheet, back for the delete', async () => {
            const streamThree = Number((await db.createStream({ user_id: 3, channel_id: chan.id, title: 'one part, Media slow', protocol: 'webrtc' })).lastInsertRowid);
            VODS[504] = { id: 504, user_id: 3, stream_id: streamThree, title: 'Only part', visibility: 'public', is_public: 1, status: 'ready' };
            Object.assign(CLIPS, {
                920: { id: 920, vod_id: 504, stream_id: streamThree, user_id: 3, auto_generated: 0 },
                921: { id: 921, vod_id: null, stream_id: streamThree, user_id: 3, auto_generated: 0 },   // names no recording
            });
            deletedClips.splice(0);
            const { listVods } = media;
            media.listVods = async () => { throw new media.MediaApiError('Media is away', 503, {}); };
            const sheet = (await call('GET', '/api/vods/504/related', 3)).json;
            media.listVods = listVods;
            assert.deepStrictEqual(sheet.clips, { yours: 1, others: 0, unnamed: 1 }, 'the sheet is told 921 stays');
            // The sheet sends back what it promised; Media now says 504 is the stream's only recording.
            const r = await call('DELETE', '/api/vods/504', 3, { with: ['clips', 'keep:unnamed'] });
            assert.deepStrictEqual([r.status, r.json.removed, deletedClips.splice(0)], [200, { clips: 1 }, [920]], r.text);
            assert.ok(CLIPS[921], 'the clip the sheet said stays is still there');
            delete CLIPS[921];
        });

        await check('the sheet says how many of the stream\'s clips stay', async () => {
            // The real sheet in a bare page: what it shows under "Also delete" for an answer of GET /related.
            const keepText = async (clips) => {
                const made = [];
                const node = (tag) => {
                    const n = { tag, children: [], hidden: false, textContent: '', className: '', checked: false, value: '', disabled: false, on: {},
                        append(...c) { this.children.push(...c); }, remove() { this.removed = true; }, setAttribute() {},
                        addEventListener(t, f) { this.on[t] = f; }, focus() {}, showModal() {}, close() {} };
                    made.push(n);
                    return n;
                };
                const win = { api: async () => ({ title: 'Part 1', clips, moments: 0, pastes: 0 }) };
                const ctx = { window: win, document: { createElement: node, body: { append() {} } } };
                require('vm').runInNewContext(fs.readFileSync(path.join(__dirname, '..', 'public/js/vod-delete.js'), 'utf8'), ctx);
                const asked = win.VodDelete.ask(501);
                for (let i = 0; i < 5; i++) await new Promise((res) => setImmediate(res));
                const keep = made.find((n) => n.className === 'vod-del-keep');
                made.find((n) => n.tag === 'form').on.submit({ preventDefault() {} });
                lastChoice = await asked;
                return keep.hidden ? '' : keep.textContent;
            };
            let lastChoice = null;
            assert.strictEqual(await keepText({ yours: 2, others: 1, unnamed: 3 }),
                '1 clip other people made from it stay theirs. 3 clips of the stream are not tied to one video, so they stay.');
            assert.strictEqual(await keepText({ yours: 2, others: 0, unnamed: 1 }), '1 clip of the stream is not tied to one video, so it stays.');
            assert.deepStrictEqual([...lastChoice.with], ['clips', 'keep:unnamed'], 'the delete is told to keep what the sheet said stays');
            assert.strictEqual(await keepText({ yours: 2, others: 2 }), '2 clips other people made from it stay theirs.', 'an answer without the count says what it did');
            assert.strictEqual(await keepText({ yours: 2, others: 0, unnamed: 0 }), '');
            assert.deepStrictEqual([...lastChoice.with], ['clips'], 'nothing promised, nothing added');
        });

        await check('the pages ask with the sheet, and keep the old question if it cannot load', async () => {
            const read = (p) => fs.readFileSync(path.join(__dirname, '..', p), 'utf8');
            const dash = read('public/js/dashboard.js');
            assert.match(dash, /await ov\.load\('vodDelete'\); choice = await window\.VodDelete\.ask\(vodId\);/);
            assert.match(dash, /method: 'DELETE', body: \{ with: choice\.with \}/);
            assert.match(read('public/js/broadcast.js'), /choice = await window\.VodDelete\.ask\(id, \{ title: btn\.dataset\.title \|\| '' \}\);/);
            const feats = JSON.parse(read('public/features.json'));
            assert.deepStrictEqual((feats.features || feats).vodDelete, { css: ['/css/features/vod-delete.css'], js: ['/js/vod-delete.js'] });
            const sheet = read('public/js/vod-delete.js');
            assert.match(sheet, /b\.setAttribute\('role', 'switch'\);/, 'switches, not bare checkboxes');
            assert.match(sheet, /other people made from it stay theirs\./);
            // 12-12 (plan 10m F): keep a copy first: the video's own download (the signed link for a private one).
            assert.match(sheet, /'Download a copy first'/);
            assert.match(sheet, /window\.api\(`\/vods\/\$\{encodeURIComponent\(vodId\)\}\/download-url\?name=/, 'from the download route the Video menu uses');
            assert.match(sheet, /form\.append\(h, lead, facts, goes, also, keep, copy, actions\);/, 'above the two answers');
            assert.match(read('public/css/features/vod-delete.css'), /@media \(max-width: 600px\) \{\n\s+dialog\.vod-del \{ width: 100%; margin: auto 0 0;/, 'a sheet from the bottom on a phone');
        });
    } finally {
        server.close();
    }
    if (failures) { quiet(`${failures} failed`); process.exit(1); }
    quiet('vod delete with what came from it: all passed');
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
