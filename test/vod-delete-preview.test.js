/**
 * Plan 16: before a creator deletes a video, the delete sheet shows Media's own preview of the delete (GET
 * /vods/:id/deletion-preview): the owner and the exact UTC time it was made, that it cannot be undone, a hold that blocks
 * it, a recording it would stop, and the clips that would stop playing or could not finish.
 *
 * GET /api/vods/:id/related carries it as `preview` only with LIVE_VOD_DELETE_PREVIEW=1 (off by default), asks Media as
 * the VOD's owner (so another person's private clip is not counted), and leaves it null when Media cannot answer.
 * VodDelete.checks(preview) turns it into the sheet's lines; a hold turns Delete off.
 *
 *   node test/vod-delete-preview.test.js
 */
'use strict';
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const vm = require('vm');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-vod-del-preview-'));
process.env.DATA_DIR = tmp;
process.env.NODE_ENV = 'test';
delete process.env.LIVE_VOD_DELETE_PREVIEW;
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
    await addUser(9, 'modmary', 'admin');

    const media = require('../server/media-client');
    const VODS = {
        600: { id: 600, user_id: 3, stream_id: null, title: 'Late show', visibility: 'public', is_public: 1, status: 'ready' },
        601: { id: 601, user_id: 3, stream_id: null, title: 'Held', visibility: 'public', is_public: 1, status: 'ready' },
        602: { id: 602, user_id: 3, stream_id: null, title: 'Old Media', visibility: 'public', is_public: 1, status: 'ready' },
    };
    const PREVIEWS = {
        600: {
            vod: { id: 600, title: 'Late show', owner_user_id: 3, stream_id: null, created_at: '2026-12-21T23:41:07.000Z', timezone: 'UTC' },
            irreversible: true, can_delete: true, blocked: null,
            ongoing: { recording: { state: 'active', last_activity_at: null }, upload: { state: 'none', last_activity_at: null }, stops_on_delete: true },
            clips: { scope: 'yours_and_public', total: 4, keeps_playing: 1, stops_playing: 2, cannot_finish: 1, not_playing_now: 0, limit: 1, items: [], next_after: null },
            not_counted_here: ['comments', 'ai_notes', 'rundown', 'pastes', 'feed'],
        },
        601: {
            vod: { id: 601, title: 'Held', owner_user_id: 3, stream_id: null, created_at: '2026-11-02T08:05:00.000Z', timezone: 'UTC' },
            irreversible: true, can_delete: false, blocked: { code: 'media.object.held', reason: 'VOD is under a retention hold' },
            ongoing: { recording: { state: 'none', last_activity_at: null }, upload: { state: 'none', last_activity_at: null }, stops_on_delete: false },
            clips: { total: 0, keeps_playing: 0, stops_playing: 0, cannot_finish: 0, not_playing_now: 0, items: [] },
        },
    };
    const asked = [];
    media.getVod = async (id) => { const v = VODS[Number(id)]; if (!v) throw new media.MediaApiError('VOD not found', 404, { error: 'VOD not found' }); return { ...v }; };
    media.listClips = async () => ({ clips: [] });
    media.listVods = async () => ({ vods: [] });
    media.vodDeletionPreview = async (id, opts = {}) => {
        asked.push({ id: Number(id), actingUser: opts.actingUser });
        const p = PREVIEWS[Number(id)];
        if (!p) throw new media.MediaApiError('Not found', 404, { error: 'Not found' });   // a Media without the route
        return structuredClone(p);
    };

    const express = require('express');
    const app = express();
    app.use(express.json());
    app.use('/api/vods', require('../server/media-proxy/vods'));
    const server = http.createServer(app).listen(0);
    if (!server.listening) await new Promise((r) => server.once('listening', r));
    const get = (p, user) => new Promise((resolve, reject) => {
        const req = http.request({ port: server.address().port, path: p, method: 'GET', headers: { 'x-test-user': String(user) } }, (res) => {
            let text = '';
            res.on('data', (c) => { text += c; });
            res.on('end', () => { let json = null; try { json = JSON.parse(text); } catch { /* */ } resolve({ status: res.statusCode, json, text }); });
        });
        req.on('error', reject);
        req.end();
    });

    // The sheet's code, as a browser would load it.
    const sheetSrc = fs.readFileSync(path.join(__dirname, '..', 'public/js/vod-delete.js'), 'utf8');
    const win = {};
    vm.runInNewContext(sheetSrc, { window: win, document: {} });
    const { checks } = win.VodDelete;

    try {
        await check('off by default: no preview, and Media is not asked', async () => {
            const r = await get('/api/vods/600/related', 3);
            assert.strictEqual(r.status, 200, r.text);
            assert.strictEqual(r.json.preview, null);
            assert.strictEqual(asked.length, 0);
        });

        process.env.LIVE_VOD_DELETE_PREVIEW = '1';

        await check('on: the owner, the UTC time, irreversible, the recording it stops and each clip fate, asked as the owner', async () => {
            const r = await get('/api/vods/600/related', 3);
            assert.strictEqual(r.status, 200, r.text);
            assert.deepStrictEqual(r.json.preview, {
                owner: { id: 3, username: 'alice' },
                created_at: '2026-12-21T23:41:07.000Z',
                timezone: 'UTC',
                irreversible: true,
                can_delete: true,
                held: false,
                recording: 'active',
                stops_on_delete: true,
                clips: { total: 4, stops_playing: 2, cannot_finish: 1, keeps_playing: 1 },
            });
            assert.deepStrictEqual(asked.pop(), { id: 600, actingUser: 3 });
        });

        await check('a moderator sees it too, and Media is still asked as the owner', async () => {
            const r = await get('/api/vods/600/related', 9);
            assert.strictEqual(r.status, 200, r.text);
            assert.strictEqual(r.json.preview.owner.username, 'alice');
            assert.deepStrictEqual(asked.pop(), { id: 600, actingUser: 3 });
        });

        await check('Media is asked for the preview while the clip lookup still waits, not after it (a slow Media must not add both waits)', async () => {
            // The sheet's read gives up after 20 s (app.js api()); after the lookups, the preview's 5 s pushed a slow Media
            // past it and the sheet lost the clips, moments and pastes it offers.
            const listClips = media.listClips;
            let askedWhileLooking = null;
            media.listClips = async () => {
                const before = asked.length;
                await new Promise((r) => setImmediate(r));
                askedWhileLooking = asked.length > before;
                return { clips: [] };
            };
            try {
                const r = await get('/api/vods/600/related', 3);
                assert.strictEqual(r.status, 200, r.text);
                assert.strictEqual(r.json.preview.owner.username, 'alice');
                assert.strictEqual(askedWhileLooking, true, 'the preview waited for the clip lookup');
                assert.deepStrictEqual(asked.pop(), { id: 600, actingUser: 3 });
            } finally { media.listClips = listClips; }
        });

        await check('a hold says it cannot be deleted', async () => {
            const r = await get('/api/vods/601/related', 3);
            assert.strictEqual(r.json.preview.held, true);
            assert.strictEqual(r.json.preview.can_delete, false);
            assert.strictEqual(r.json.preview.stops_on_delete, false);
        });

        await check('a Media without the preview leaves the sheet as it was', async () => {
            const r = await get('/api/vods/602/related', 3);
            assert.strictEqual(r.status, 200, r.text);
            assert.strictEqual(r.json.preview, null);
            assert.strictEqual(r.json.title, 'Old Media');
        });

        await check('the sheet says it in words: owner and UTC time, cannot be undone, recording, clips', async () => {
            const r = await get('/api/vods/600/related', 3);
            assert.deepStrictEqual(JSON.parse(JSON.stringify(checks(r.json.preview))), [
                { kind: 'fact', text: 'Owner: @alice · Made: 2026-12-21 23:41 UTC' },
                { kind: 'warn', text: 'This can’t be undone.' },
                { kind: 'warn', text: 'It’s still recording: deleting stops the recording.' },
                { kind: 'warn', text: '2 clips will stop playing: they play from this video.' },
                { kind: 'warn', text: '1 clip still being made can’t finish.' },
            ]);
        });

        await check('the sheet blocks a held video and words a recording Media cannot read', async () => {
            const held = JSON.parse(JSON.stringify(checks((await get('/api/vods/601/related', 3)).json.preview)));
            assert.deepStrictEqual(held.map((l) => l.kind), ['fact', 'warn', 'block']);
            assert.strictEqual(held[2].text, 'It’s on hold, so it can’t be deleted now.');
            const maybe = checks({ owner: { id: 3 }, created_at: null, recording: 'unknown', stops_on_delete: null, clips: {} });
            assert.strictEqual(maybe[0].text, 'Owner: account 3 · Made: unknown');
            assert.strictEqual(maybe[2].text, 'It may still be recording: deleting would stop it.');
            assert.deepStrictEqual(JSON.parse(JSON.stringify(checks(null))), [], 'no preview: no lines');
            assert.match(sheetSrc, /if \(r && r\.preview && \(r\.preview\.held \|\| r\.preview\.can_delete === false\)\) go\.disabled = true;/, 'Delete is off on hold');
        });
    } finally {
        server.close();
    }
    if (failures) { quiet(`${failures} failed`); process.exit(1); }
    quiet('vod delete preview: all passed');
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
