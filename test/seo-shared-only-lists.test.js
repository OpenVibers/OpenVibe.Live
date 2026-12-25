/**
 * Server-drawn lists and channel pages (server/seo/pages.js) list only what everyone may see. Media's lists can hold a
 * recording shared with named people (audience 'people') or a clip shared by link (audience 'link') while the row's
 * visibility column still says public: the home page, /vods, /clips, /@name and its sections, and their Markdown
 * twins, leave both out, as feeds.js and content/feed.js do. A row from before audiences existed (no audience field)
 * is still listed by its visibility.
 *
 * Media and Community are stubbed in-process; the SEO middleware, the agent layer's twins and the SPA fallback are
 * mounted as server/index.js mounts them.
 *
 *   node test/seo-shared-only-lists.test.js
 */
'use strict';
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');

process.env.NODE_ENV = 'test';
// A fresh data directory, so a run on its own (no DATABASE_URL: PGlite under DATA_DIR) starts from an empty database.
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-seo-shared-only-'));
process.env.DATA_DIR = dataDir;
const quiet = console.log;
console.log = (...a) => { if (!/^\[/.test(String(a[0]))) quiet(...a); };
console.warn = () => {};
console.error = () => {};

const db = require('../server/db/database');
const auth = require('../server/auth/auth');
auth.optionalAuth = (req, res, next) => next();

// ── OpenVibe.Media stand-in: what its public lists answer ──
const media = require('../server/media-client');
const missing = () => new media.MediaApiError('not found', 404, { error: 'not found' });
const at = '2026-12-20 12:00:00';
const VODS = [
    { id: 300, user_id: 7, title: 'Open build night', visibility: 'public', is_public: true, audience: 'public', status: 'ready', duration_seconds: 3600, created_at: at },
    // Made before audiences existed: no audience field, visibility decides.
    { id: 301, user_id: 7, title: 'Older open stream', visibility: 'public', is_public: true, status: 'ready', duration_seconds: 1800, created_at: at },
    { id: 302, user_id: 7, title: 'Shared with Dana only', visibility: 'public', is_public: true, audience: 'people', status: 'ready', duration_seconds: 900, created_at: at },
];
const CLIPS = [
    { id: 400, user_id: 7, channel_user_id: 7, vod_id: 300, title: 'Open saw clip', visibility: 'public', is_public: true, audience: 'public', status: 'ready', auto_generated: false, duration_seconds: 20, created_at: at },
    { id: 401, user_id: 7, channel_user_id: 7, vod_id: 300, title: 'Link only cut', visibility: 'public', is_public: true, audience: 'link', status: 'ready', auto_generated: false, duration_seconds: 15, created_at: at },
    { id: 402, user_id: 7, channel_user_id: 7, vod_id: 300, title: 'Named people moment', visibility: 'public', is_public: true, audience: 'people', status: 'ready', auto_generated: true, duration_seconds: 25, created_at: at },
];
const HIDDEN = ['Shared with Dana only', 'Link only cut', 'Named people moment'];
const SHOWN = ['Open build night', 'Older open stream', 'Open saw clip'];
media.listVods = async (q = {}) => {
    const rows = VODS.filter((v) => q.user_id == null || String(v.user_id) === String(q.user_id));
    return { vods: rows.map((v) => ({ ...v })), total: rows.length };
};
media.listClips = async (q = {}) => {
    const rows = CLIPS.filter((c) => (q.user_id == null || String(c.user_id) === String(q.user_id))
        && (q.channel_user_id == null || String(c.channel_user_id) === String(q.channel_user_id))
        && (q.auto_generated == null || Number(c.auto_generated) === Number(q.auto_generated)));
    return { clips: rows.map((c) => ({ ...c })), total: rows.length };
};
media.getVod = async (id) => { const v = VODS.find((x) => x.id === Number(id)); if (!v) throw missing(); return { ...v }; };
media.getClip = async (id) => { const c = CLIPS.find((x) => x.id === Number(id)); if (!c) throw missing(); return { ...c }; };
media.request = async () => { throw new media.MediaApiError('stubbed', 0, null); };
const pastesClient = require('../server/pastes-client');
pastesClient.listPastes = async () => ({ pastes: [] });
pastesClient.getPaste = async () => { throw missing(); };
require('../server/media-proxy/lookups').userPastes = async () => ({ pastes: [], total: 0 });

// ── The app, mounted as server/index.js mounts it ──
const express = require('express');
const seo = require('../server/seo');
const pageStatus = require('../server/web/page-status');
const app = express();
require('../server/web/video-handover').register(app);
seo.register(app);
require('../server/agent-pages').mount(app);
const sendShell = require('../server/web/shell').createSendShell({
    shellHtml: seo.shellHtml,
    sendDocument: async () => false,
    assets: { setNoCache: (res) => res.setHeader('Cache-Control', 'no-cache'), cspReportOnly: () => '' },
});
app.get('*', pageStatus.spaFallback((res, urlPath) => sendShell(res, urlPath)));

let base;
function get(p, headers = {}) {
    return new Promise((resolve, reject) => {
        const req = http.request(base + p, { method: 'GET', headers }, (res) => {
            let body = '';
            res.on('data', (c) => { body += c; });
            res.on('end', () => resolve({ status: res.statusCode, body, type: res.headers['content-type'] || '' }));
        });
        req.on('error', reject);
        req.end();
    });
}

let failures = 0;
async function check(name, fn) {
    try { await fn(); quiet('  ✓', name); }
    catch (e) { failures++; quiet('  ✗', name, '\n     ', e.message); }
}

const PAGES = [
    ['/', ['Open build night', 'Open saw clip']],
    ['/vods', ['Open build night', 'Older open stream']],
    ['/clips', ['Open saw clip']],
    ['/@carol', SHOWN],
    ['/@carol?section=videos', ['Open build night', 'Older open stream']],
    ['/@carol?section=clips', ['Open saw clip']],
    ['/@carol?section=clips-taken', ['Open saw clip']],
];
const TWINS = [
    ['/index.md', ['Open build night', 'Open saw clip']],
    ['/vods.md', ['Open build night', 'Older open stream']],
    ['/clips.md', ['Open saw clip']],
    ['/@carol.md', SHOWN],
];

const server = http.createServer(app).listen(0, '127.0.0.1', async () => {
    await db.initDb();
    await db.getDb().prepare(
        `INSERT INTO users (id, username, display_name, email, password_hash, role, bio, created_at) OVERRIDING SYSTEM VALUE
         VALUES (7, 'carol', 'Carol', 'carol@x', 'x', 'streamer', 'I build things.', '2025-01-01 00:00:00')`).run();
    await db.ensureChannel(7);
    base = `http://127.0.0.1:${server.address().port}`;
    quiet('Server-drawn lists leave out what is shared only with named people or by link');

    for (const [p, shown] of PAGES) {
        await check(`${p} lists the public rows and neither shared-only title`, async () => {
            const r = await get(p, { accept: 'text/html' });
            assert.strictEqual(r.status, 200, p);
            for (const t of shown) assert.ok(r.body.includes(t), `${p} lists "${t}"`);
            for (const t of HIDDEN) assert.ok(!r.body.includes(t), `${p} must not name "${t}"`);
            assert.ok(!/\/v\/302"|\/c\/401"|\/c\/402"/.test(r.body), `${p} links none of them`);
        });
    }
    for (const [p, shown] of TWINS) {
        await check(`${p} (Markdown twin) lists the public rows and neither shared-only title`, async () => {
            const r = await get(p);
            assert.strictEqual(r.status, 200, p);
            assert.match(r.type, /markdown/, p);
            for (const t of shown) assert.ok(r.body.includes(t), `${p} lists "${t}"`);
            for (const t of HIDDEN) assert.ok(!r.body.includes(t), `${p} must not name "${t}"`);
        });
    }
    await check('_pub: the audience decides as well as the visibility column', async () => {
        const { _pub } = require('../server/seo/pages');
        assert.strictEqual(_pub({ visibility: 'public', is_public: true, audience: 'public' }), true);
        assert.strictEqual(_pub({ visibility: 'public', is_public: true }), true, 'a row from before audiences');
        assert.strictEqual(_pub({ is_public: 1 }), true, 'a legacy row with no visibility');
        for (const audience of ['people', 'link', 'private']) assert.strictEqual(_pub({ visibility: 'public', is_public: true, audience }), false, audience);
        assert.strictEqual(_pub({ visibility: 'unlisted', is_public: true }), false);
        assert.strictEqual(_pub({ visibility: 'private' }), false);
        assert.strictEqual(_pub(null), false);
    });

    server.close();
    try { await db.close(); } catch { /* */ }
    fs.rmSync(dataDir, { recursive: true, force: true });
    quiet(failures ? `\n${failures} failed` : '\nall passed');
    process.exit(failures ? 1 : 0);
});
