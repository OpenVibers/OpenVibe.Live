'use strict';
// Always on for every slot, in real Chrome at 390 (touch) and 1280, dark and light: the Restream tab's card
// (public/js/restream-always-on.js) against the real /api/restream/always-on (server/openre/always-on.js) for a slot
// Live takes in itself (ingest_authority 'live', goes live in the browser) with no stream at OpenRestream yet. The card
// is there, off, with the slot's finished public recordings from Media and its places; the switch makes the stream
// there and turns it on, and where the person streams to stays as it was. OpenRestream and Media are stubbed at Live's
// clients; the screenshots are written to the system's temp folder.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const harness = require('openvibe-shared/browser-harness');
if (process.env.OV_SKIP_BROWSER === '1' || !harness.findChrome()) { console.log('restream-always-on-every-slot-chrome: skipped (no Chrome)'); process.exit(0); }

process.env.NODE_ENV = 'test';
process.env.OPENRE_URL = 'http://127.0.0.1:9';
process.env.OV_OAUTH_CLIENT_SECRET = 'test-secret';
process.env.LIVE_RERUNS = '1';
delete process.env.LIVE_RESTREAM_BY;

const ROOT = path.join(__dirname, '..');
const SUBJECT = 'usr_01J0000000000000000000000B';
const db = require('../server/db/database');
const auth = require('../server/auth/auth');
auth.requireAuth = async (req, res, next) => {
    req.user = await db.getUserById(Number(req.headers['x-test-user'] || 0));
    if (!req.user) return res.status(401).json({ error: 'Authentication required' });
    next();
};
const client = require('../server/openre/openre-client');
const media = require('../server/media-client');

const page = (theme, slot) => `<!doctype html><html lang="en" data-theme="${theme}" data-theme-mode="${theme}" class="${theme === 'light' ? 'theme-light' : ''}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<link rel="stylesheet" href="/css/style.css"><link rel="stylesheet" href="/css/features/broadcast.css"><title>Always on</title>${theme === 'light' ? '<style>:root{--bg-primary:#f6f7fb;--bg-card:#fff;--text-primary:#14161c;--text-secondary:#4a5060;--text-muted:#5f6675;color-scheme:light}body{background:#f6f7fb!important;color:#14161c}</style>' : ''}</head><body style="padding:16px">
<div style="max-width:640px"><div id="a"><div id="list-a"></div></div></div>
<script>
// api() as the site's: JSON to /api, an error carries status, message and data.
window.api = async (p, o = {}) => {
    const r = await fetch('/api' + p, { method: o.method || 'GET', headers: { 'content-type': 'application/json', 'x-test-user': '951' }, body: o.body ? JSON.stringify(o.body) : undefined });
    const data = await r.json().catch(() => null);
    if (!r.ok) throw Object.assign(new Error((data && data.error) || 'failed'), { status: r.status, data });
    return data;
};
window.toasts = [];
window.toast = (m, k) => toasts.push(k + ': ' + m);
window.until = (fn, ms) => new Promise((resolve) => {
    if (fn()) return resolve(true);
    const mo = new MutationObserver(() => { if (fn()) { mo.disconnect(); resolve(true); } });
    mo.observe(document.body, { childList: true, subtree: true, attributes: true, characterData: true });
    setTimeout(() => { mo.disconnect(); resolve(fn()); }, ms);
});
window.look = () => {
    const card = document.querySelector('#a .rs-ao');
    const targets = [...card.querySelectorAll('button, input')].filter((e) => e.offsetParent);
    const rects = [card, ...targets].map((e) => e.getBoundingClientRect());
    return { sw: document.documentElement.scrollWidth, out: rects.filter((x) => x.right > innerWidth + 0.5 || x.left < -0.5).length,
        // What a finger hits: the box, and for the switch the room its ::after adds around the pill.
        small: targets.filter((e) => { const r = e.getBoundingClientRect(), p = getComputedStyle(e, '::after'), add = (a, b) => (p.content !== 'none' && p.position === 'absolute' ? -parseFloat(p[a]) - parseFloat(p[b]) : 0); return r.height + add('top', 'bottom') < 43.5 || r.width + add('left', 'right') < 43.5; }).map((e) => e.className + ':' + e.textContent),
        native: card.querySelectorAll('input[type=checkbox], input[type=radio], select').length,
        fg: getComputedStyle(card).color, bg: getComputedStyle(document.body).backgroundColor, coarse: matchMedia('(pointer: coarse)').matches,
        sw_on: card.querySelector('[role=switch]').getAttribute('aria-checked'), now: (card.querySelector('.rs-ao-now') || {}).textContent || '',
        rows: [...card.querySelectorAll('.rs-ao-rec .rs-ao-txt')].map((r) => r.textContent), pics: card.querySelectorAll('.rs-ao-pic img').length,
        places: [...card.querySelectorAll('.rs-ao-places li')].map((l) => l.textContent) };
};
window.SLOT = ${slot};
</script>
<script src="/js/restream-always-on.js"></script></body></html>`;

(async () => {
    await db.initDb();
    const d = db.getDb();
    await d.prepare("INSERT INTO users (id, username, display_name, password_hash, role) OVERRIDING SYSTEM VALUE VALUES (951, 'phoner', 'Phoner', 'x', 'streamer')").run();
    await db.ensureChannel(951);
    await d.prepare(`INSERT INTO linked_accounts (user_id, service, service_user_id, subject_id) VALUES (951, 'network', '951', '${SUBJECT}')`).run();
    const slot = Number((await db.createManagedStream({ user_id: 951, channel_id: (await db.getChannelByUserId(951)).id, title: 'Phone', slug: 'phone',
        protocol: 'webrtc', streaming_method: 'browser', stream_key: 'phonekey951' })).lastInsertRowid);
    await db.createRestreamDestination(951, { managed_stream_id: slot, platform: 'twitch', name: 'Twitch', server_url: 'rtmp://live.twitch.tv/app', stream_key: 'live_x' });

    media.listVods = async () => ({ vods: [
        { id: 91, user_id: 951, managed_stream_id: slot, visibility: 'public', status: 'ready', title: 'Sunday walk by the river, the long version with the ducks', started_at: '2026-12-20 18:00:00', duration_seconds: 5400, thumbnail_url: '/no-such-picture.jpg' },
        { id: 92, user_id: 951, managed_stream_id: slot, visibility: 'public', status: 'ready', title: null, started_at: '2026-12-10 18:00:00', duration_seconds: 2700 },
        { id: 93, user_id: 951, managed_stream_id: slot, visibility: 'private', status: 'ready', title: 'Private one', started_at: '2026-12-01 18:00:00', duration_seconds: 60 },
    ] });
    let made = null, plan = null;
    const creates = [];
    client.streamForSlot = async () => made;
    client.createStreamForSlot = async (s, o) => { creates.push([s.id, o.subject]); made = { id: 'str_phone', protocols: o.protocols }; return made; };
    client.request = async (method, p, o = {}) => {
        assert.strictEqual(p, '/api/v1/streams/str_phone/always-on');
        assert.strictEqual(o.subject, SUBJECT);
        if (method === 'PUT') plan = o.body;
        return { always_on: plan || { on: false, recordings: [], hours: [], time_zone: 'UTC' }, recordings: [],
            places: [{ place: 'openvibe-live', name: 'OpenVibe.Live', reruns: true, why: 'OpenVibe.Live shows it with a Rerun mark and the day it was recorded.' }],
            // A stream just made: OpenRestream has no lineage answer for it yet, so it lists none of Live's recordings.
            live_recordings: { listed: false, why: 'OpenVibe.Live has not confirmed this stream is yours yet. Try again in a minute.', not_playing: [] },
            now: plan && plan.on ? { plays: false, why: 'Choose a recording to play.' } : { plays: false, why: 'Always on is off.' } };
    };

    const express = require('express');
    const app = express();
    app.use(express.json());
    app.use('/api/restream', require('../server/streaming/restream-routes'));
    app.get(/^\/page-(dark|light)$/, (req, res) => res.type('html').send(page(req.params[0], slot)));
    app.use((req, res) => {
        const f = path.join(ROOT, 'public', req.path);
        if (f.startsWith(path.join(ROOT, 'public')) && fs.existsSync(f) && fs.statSync(f).isFile()) return res.type(f.endsWith('.css') ? 'css' : 'js').send(fs.readFileSync(f));
        res.status(404).end();
    });
    const server = http.createServer(app);
    const sink = http.createServer((_req, res) => { res.writeHead(404); res.end(); });
    sink.on('connect', (_req, socket) => socket.destroy());
    await Promise.all([server, sink].map((s) => new Promise((r) => s.listen(0, '127.0.0.1', r))));
    const base = `http://127.0.0.1:${server.address().port}`;
    const browser = await harness.launch({ args: ['--proxy-server=http://127.0.0.1:' + sink.address().port] });
    const json = async (p, expr) => JSON.parse(await p.evaluate(`JSON.stringify(${expr})`));
    const shots = [];
    try {
        for (const [w, theme, touch] of [[390, 'dark', true], [390, 'light', true], [1280, 'dark', false], [1280, 'light', false]]) {
            made = null; plan = null; creates.length = 0;
            const at = `${w}/${theme}`;
            const ctx = await browser.newContext();
            const p = await harness.openPage(browser, ctx, { width: w, height: 900 });
            if (touch) await p.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 });
            await p.goto(`${base}/page-${theme}`, { maxMs: 8000 });
            await p.evaluate(`ovRestreamAlwaysOn.show(document.getElementById('list-a'), SLOT, {})`);
            const fit = (l, what) => {
                assert.ok(l.sw <= w && l.out === 0, `${at} ${what}: inside the screen (${l.sw}, ${l.out} out)`);
                if (l.coarse) assert.deepStrictEqual(l.small, [], `${at} ${what}: 44 px targets on touch`);
                assert.strictEqual(l.native, 0, `${at} ${what}: no native checkbox or select`);
                assert.notStrictEqual(l.fg, l.bg, `${at} ${what}: the words are not the page's colour`);
            };
            const shoot = async (name) => {
                const { data } = await p.send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: true });
                const file = path.join(os.tmpdir(), `always-on-every-slot-${name}-${w}-${theme}.png`);
                fs.writeFileSync(file, Buffer.from(data, 'base64'));
                shots.push(file);
            };

            // The card for a slot Live takes in, with no stream there yet: from what Live knows.
            let l = await json(p, 'look()');
            fit(l, 'first look');
            assert.strictEqual(l.sw_on, 'false', `${at}: off; nothing is switched on for anybody`);
            assert.strictEqual(l.now, 'Always on is off.');
            assert.strictEqual(l.rows.length, 2, `${at}: the slot's finished public recordings, the private one left out`);
            assert.match(l.rows[0], /Sunday walk.*1 h 30 min/);
            assert.match(l.rows[1], /^(10 December 2026|December 10, 2026).*45 min/, `${at}: no title: the day (${l.rows[1]})`);
            assert.strictEqual(l.pics, 1);
            assert.deepStrictEqual(l.places, ['OpenVibe.Live: carries itOpenVibe.Live shows it with a Rerun mark and the day it was recorded.',
                'Twitch: does not carry itLive sends only your live streams there, never a rerun.'], `${at}: its places`);
            assert.strictEqual(creates.length, 0, `${at}: looking makes nothing at OpenRestream`);
            await shoot('off');

            // The switch: the first save makes the stream there, in the person's name, and the card says it is on.
            await p.evaluate(`document.querySelector('#a [role=switch]').click()`);
            assert.ok(await p.evaluate(`until(() => document.querySelector('#a [role=switch]').getAttribute('aria-checked') === 'true' && toasts.length > 0, 5000)`), `${at}: switched on`);
            l = await json(p, 'look()');
            fit(l, 'switched on');
            assert.deepStrictEqual(await json(p, 'toasts'), ['success: Always on is on.']);
            assert.deepStrictEqual(creates, [[slot, SUBJECT]], `${at}: its stream there made once, the person's`);
            assert.strictEqual(plan.on, true);
            assert.strictEqual(l.now, 'Choose a recording to play.', `${at}: now OpenRestream's own words`);
            assert.strictEqual(l.places.length, 2, `${at}: Live's own places still said`);
            assert.strictEqual(l.rows.length, 2, `${at}: the recordings stay while OpenRestream cannot list them yet`);
            assert.match(l.rows[0], /not confirmed this stream is yours yet/, `${at}: with its reason`);
            assert.deepStrictEqual(await json(p, `[...document.querySelectorAll('#a .rs-ao-tick')].map((b) => b.disabled)`), [true, true], `${at}: not to be ticked until then`);
            const row = await db.getManagedStreamById(slot);
            assert.deepStrictEqual([row.ingest_authority, row.stream_key], ['live', 'phonekey951'], `${at}: where the person streams to is unchanged`);
            await shoot('on');
            await p.close();
        }
    } finally {
        await browser.close().catch(() => {});
        server.close();
        sink.close();
    }
    console.log(`restream-always-on-every-slot-chrome: a slot Live takes in gets the card at 390 and 1280, dark and light; the switch makes its stream there\n  ${shots.join('\n  ')}`);
    process.exit(0);
})().catch((e) => { process.stderr.write(`${e.stack || e}\n`); process.exit(1); });
