'use strict';
// The Restream tab before and after a person's destinations move to OpenRestream, in Chrome: the studio's Restream
// sheet and the Go live panel, drawn by their own code from the real /api/restream routes, for every kind of
// destination (YouTube linked with a kept title, Twitch with chat relay, Kick, a custom RTMP that is off, SRT, one
// paused after failures) during a stream (live, failed, starting). Before: Live's rows and Live's own restream status.
// After: the same situation at OpenRestream (test/helpers/openre-destinations-fake.js). The same picture, pixel for
// pixel, and the same words, at 390 and 1280 px, light and dark. No request leaves this machine.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const h = require('openvibe-shared/browser-harness');

if (process.env.OV_SKIP_BROWSER === '1' || !h.findChrome()) { console.log('openre-restream-tab-chrome: skipped (no Chrome)'); process.exit(0); }
process.env.NODE_ENV = 'test';
process.env.OPENRE_URL = 'http://127.0.0.1:9';
process.env.OV_OAUTH_CLIENT_SECRET = 'test-secret';
delete process.env.LIVE_RESTREAM_BY;
const say = console.log;
console.log = () => {};
console.warn = () => {};

const shared = path.dirname(require.resolve('openvibe-shared/package.json'));
const { BUILTIN_THEMES } = require(path.join(shared, 'builtin-themes.js'));
const { gotoReady } = require('./helpers/chrome-ready');
const db = require('../server/db/database');
const auth = require('../server/auth/auth');
auth.requireAuth = async (req, res, next) => { req.user = await db.getUserById(901); next(); };
const fake = require('./helpers/openre-destinations-fake');
const feed = require('../server/openre/live-feed');
const manager = require('../server/streaming/restream-manager');

const root = path.join(__dirname, '..', 'public');
const read = (name) => fs.readFileSync(path.join(root, name), 'utf8');
function section(src, startMarker, endMarker) {
    const start = src.indexOf(startMarker), end = src.indexOf(endMarker, start + 1);
    assert.ok(start >= 0 && end > start, startMarker);
    return src.slice(start, end);
}
const panel = section(read('js/broadcast.js'), 'const MARK_BUSY_16', '/* ── The media library (mediasoup-client)');
const workspace = read('js/broadcast-workspace.js');
const sheet = section(workspace, 'const _wsRestreamPlatforms', '// ── Per-platform OAuth');

(async () => {
    await db.initDb();
    const ore = fake.install();
    const { slotId, ids, channelId } = await fake.person();
    const streamId = Number((await db.createStream({ user_id: 901, channel_id: channelId, managed_stream_id: slotId, title: 'On', protocol: 'webrtc' })).lastInsertRowid);
    await db.run('UPDATE streams SET is_live = 1 WHERE id = ?', [streamId]);
    manager.isPlatformLive = () => null;   // no platform is asked: the picture is of the runs alone

    const express = require('express');
    const app = express();
    app.use(express.json());
    app.use('/api/restream', require('../server/streaming/restream-routes'));
    const page = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<link rel="stylesheet" href="/style.css"><link rel="stylesheet" href="/broadcast.css"></head><body>
<div id="bc-restream-control"></div><div id="bc-ws-restream-list"></div>
<script>
const _wsState = { selectedId: ${slotId} };
const broadcastState = { activeStreamId: ${streamId}, streams: new Map() };
const getActiveStreamState = () => ({ streamData: { managed_stream_id: ${slotId} } });
function _ovRaiseToasts() {}
function _glSyncRestreams() {}
function toast() {}
function _wsConnectPlatform() {}
async function _wsLoadOAuthStatus() { return {}; }
function esc(s) { return String(s).replace(/[&<>"']/g, (c) => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c])); }
async function api(url, opts) {
    if (url === '/restream/places') return null;   // Billing's offer: not part of this picture
    const r = await fetch('/api' + url, { method: (opts && opts.method) || 'GET' });
    const body = await r.json();
    if (!r.ok) throw new Error(body.error);
    return body;
}
</script><script src="/issue.js"></script><script>
${panel}
${sheet}
window.drawn = (async () => { await _wsLoadRestreamDests(${slotId}); await loadRestreamDestinations(); await pollRestreamStatus(); return true; })();
</script></body></html>`;
    const files = { '/style.css': 'css/style.css', '/broadcast.css': 'css/features/broadcast.css', '/issue.js': 'js/restream-issue.js' };
    const server = http.createServer((req, res) => {
        if (files[req.url]) {
            res.writeHead(200, { 'content-type': req.url.endsWith('css') ? 'text/css' : 'application/javascript' });
            return res.end(read(files[req.url]));
        }
        const url = new URL(req.url, 'http://localhost');
        if (url.pathname.startsWith('/api/')) return app(req, res);
        const theme = BUILTIN_THEMES.find((t) => t.id === url.searchParams.get('ov-try'));
        if (url.pathname !== '/' || !theme) { res.writeHead(404); return res.end(); }
        const vars = Object.entries(theme.variables).map(([k, v]) => `${k}:${v}`).join(';');
        res.writeHead(200, { 'content-type': 'text/html; charset=UTF-8' }).end(page.replace('<html>', `<html data-theme="${theme.id}" data-theme-mode="${theme.mode}">`)
            .replace('</head>', `<style>:root{${vars}}</style></head>`));
    });
    const sink = http.createServer((_req, res) => { res.writeHead(404); res.end(); });
    sink.on('connect', (_req, socket) => socket.destroy());
    const listen = (s) => new Promise((r) => s.listen(0, '127.0.0.1', r));
    await Promise.all([listen(server), listen(sink)]);
    const browser = await h.launch({ args: ['--proxy-server=http://127.0.0.1:' + sink.address().port] });

    const views = [[390, 'paper'], [390, 'vibe'], [1280, 'paper'], [1280, 'vibe']];
    async function pictures() {
        const out = [];
        for (const [width, theme] of views) {
            const ctx = await browser.newContext();
            const p = await h.openPage(browser, ctx, { width, height: 2200 });
            // Still pictures: no animation frame can differ between the two (the machine may be busy, so the waits are long).
            await p.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });
            await gotoReady(p, `http://127.0.0.1:${server.address().port}/?ov-try=${theme}`, { timeout: 45000 });
            await h.eventually(async () => assert.equal(await p.evaluate('window.drawn.then(() => document.querySelectorAll("[data-restreamid]").length)'), 6), { timeout: 30000 })
                .catch(async (err) => { throw new Error(`${err.message}; page: ${JSON.stringify(p.state.errors)} ${await p.evaluate('document.body.innerText')}`); });
            await p.evaluate(`document.fonts.ready.then(() => { document.getAnimations().forEach((a) => { try { a.finish(); } catch { a.pause(); a.currentTime = 0; } }); document.activeElement && document.activeElement.blur(); })
                .then(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))))`);
            const words = await p.evaluate('document.body.innerText');
            const sideways = await p.evaluate('document.documentElement.scrollWidth > innerWidth');
            const { data } = await p.send('Page.captureScreenshot', { format: 'png' });
            out.push({ width, theme, words, sideways, png: Buffer.from(data, 'base64') });
            await p.close();
            await ctx.dispose();
        }
        return out;
    }

    try {
        // Before: Live's rows, and Live's own runs: Twitch live, YouTube failed, Kick starting.
        const run = (destId, platform, status, extra = {}) => manager.sessions.set(`${streamId}-${destId}`, { streamId, destId, destination: { platform, server_url: 'rtmps://x.test/app' },
            status, lastError: null, attempt: manager.nextAttempt(), startedAt: Date.now() - 60000, liveAt: status === 'live' ? Date.now() - 50000 : null, restartAttempts: 0, progress: null, ...extra });
        // Live for 50 s whenever it is read, as the output after is (its uptime_ms): the pictures are taken seconds apart.
        Object.defineProperty(run(ids.twitch, 'twitch', 'live').get(`${streamId}-${ids.twitch}`), 'liveAt', { get: () => Date.now() - 50000 });
        run(ids.youtube, 'youtube', 'failed', { lastError: 'YouTube refused the stream key (403 Forbidden)' });
        run(ids.kick, 'kick', 'starting');
        const before = await pictures();
        manager.sessions.clear();

        // After: moved to OpenRestream; the same runs are its outputs of the stream's feed.
        await ore.move(slotId, { failures: true });
        process.env.LIVE_RESTREAM_BY = 'person';
        await db.run("UPDATE users SET restream_by = 'openre' WHERE id = 901");
        const there = (platform, name) => [...ore.dests.values()].find((d) => d.platform === platform && d.name === name).id;
        const out = (destination_id, state, extra = {}) => ore.outputs.push({ id: `out_${destination_id}`, session_id: 'ses_live', destination_id, desired: 'run', state,
            restart_attempts: 0, max_restart_attempts: 5, started_at: new Date(Date.now() - 60000).toISOString(), live_at: state === 'live' ? new Date(Date.now() - 50000).toISOString() : null,
            uptime_ms: state === 'live' ? 50000 : 0, last_error: null, progress: null, ...extra });
        out(there('twitch', 'Twitch'), 'live');
        out(there('youtube', 'Moved on YouTube'), 'failed', { last_error: 'YouTube refused the stream key (403 Forbidden)' });
        out(there('kick', 'Kick'), 'pending');
        feed._feeds.set(streamId, { streamId, state: 'fed', sessionId: 'ses_live', transports: [] });
        const after = await pictures();
        assert.ok(ore.calls.some((c) => c.list), 'the after pictures were drawn from OpenRestream');

        for (const [i, b] of before.entries()) {
            const a = after[i];
            assert.equal(a.words, b.words, `${b.width} px, ${b.theme}: the same words`);
            assert.ok(/Twitch/.test(b.words) && /SRT box/.test(b.words) && /My server/.test(b.words), `${b.width} px: every kind is drawn`);
            assert.equal(b.sideways, false, `${b.width} px, ${b.theme}: no sideways scroll`);
            assert.ok(a.png.equals(b.png), `${b.width} px, ${b.theme}: the same picture`);
        }
        say(`openre-restream-tab-chrome: ok (${views.length} views, the same picture and words before and after)`);
    } finally {
        await browser.close();
        server.close();
        sink.close();
    }
    process.exit(0);
})().catch((err) => { console.error(err); process.exit(1); });
