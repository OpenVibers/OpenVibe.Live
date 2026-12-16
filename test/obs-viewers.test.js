/**
 * The viewer count overlay (12-16, the owner for finditfixit on IRL Pro: "a view count … across the different sites",
 * the total or each platform with its branding, OpenVibe's own included).
 *
 * - GET /api/streams/channel/:username/viewers: { username, live, total, places } summed across the live slots, or one
 *   slot's with ?slot=<id or slug>; nothing secret in it.
 * - The channel route still gives each live stream its viewer_places (both read liveCounts()).
 * - /obs/viewers/<username>[/<slot>] serves public/obs/viewers.html; the dashboard's Viewer count card builds its link.
 *
 *   node --import ./test/helpers/pg-preload.mjs test/obs-viewers.test.js
 */
'use strict';
const assert = require('assert');
const fs = require('fs');
const http = require('http');
const path = require('path');

const root = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');

(async () => {
    const db = require('../server/db/database');
    await db.initDb();
    const raw = db.getDb();
    await raw.prepare(`INSERT INTO users (id, username, display_name, email, password_hash, role, stream_key) OVERRIDING SYSTEM VALUE
                 VALUES (931, 'irlstreamer', 'IRL Streamer', 'irl@example.com', 'x', 'streamer', ?)`).run('k'.repeat(32));
    await db.ensureChannel(931);
    const channel = await db.getChannelByUserId(931);
    await raw.prepare(`INSERT INTO managed_streams (user_id, channel_id, slug, title, protocol, stream_key)
                 VALUES (931, ?, 'irl', 'IRL', 'rtmp', ?)`).run(channel.id, 'R'.repeat(40));
    const ms = await raw.prepare('SELECT id FROM managed_streams WHERE user_id = 931').get();
    await raw.prepare(`INSERT INTO streams (user_id, channel_id, title, protocol, is_live, managed_stream_id, started_at, viewer_count)
                 VALUES (931, ?, 'Walking around', 'rtmp', 1, ?, ov_now(), 7)`).run(channel.id, ms.id);
    await raw.prepare(`INSERT INTO users (id, username, display_name, email, password_hash, role) OVERRIDING SYSTEM VALUE
                 VALUES (932, 'offlineone', 'Offline One', 'off@example.com', 'x', 'streamer')`).run();
    await db.ensureChannel(932);

    const express = require('express');
    const app = express();
    app.use('/api/streams', require('../server/streaming/routes'));
    const server = http.createServer(app).listen(0);
    if (!server.listening) await new Promise((r) => server.once('listening', r));
    const getJson = (p) => new Promise((resolve, reject) => {
        http.get({ port: server.address().port, path: p }, (res) => {
            let body = '';
            res.on('data', (c) => { body += c; });
            res.on('end', () => { try { resolve({ status: res.statusCode, body: JSON.parse(body), text: body, headers: res.headers }); } catch (e) { reject(new Error(`${p}: ${res.statusCode} ${body.slice(0, 200)}`)); } });
        }).on('error', reject);
    });
    try {
        const live = await getJson('/api/streams/channel/irlstreamer/viewers');
        assert.strictEqual(live.status, 200);
        assert.strictEqual(live.body.live, true, 'live');
        assert.strictEqual(live.body.places[0].key, 'openvibe', 'OpenVibe first');
        assert.ok(live.body.places[0].count >= 7, `OpenVibe's own count (${live.body.places[0].count})`);
        assert.strictEqual(live.body.total, live.body.places.reduce((n, p) => n + (p.count || 0), 0), 'the total is the sum');
        assert.match(String(live.headers['cache-control']), /max-age=5/, 'a short public cache');
        assert.ok(!/stream_key|email|password|token/i.test(live.text), 'nothing secret');

        assert.strictEqual((await getJson('/api/streams/channel/irlstreamer/viewers?slot=irl')).body.live, true, 'one slot by slug');
        assert.strictEqual((await getJson(`/api/streams/channel/irlstreamer/viewers?slot=${ms.id}`)).body.live, true, 'or by id');
        const other = await getJson('/api/streams/channel/irlstreamer/viewers?slot=nope');
        assert.deepStrictEqual([other.body.live, other.body.total, other.body.places], [false, 0, []], 'a slot that is not live');
        const off = await getJson('/api/streams/channel/offlineone/viewers');
        assert.deepStrictEqual([off.body.live, off.body.total], [false, 0], 'offline');
        assert.strictEqual((await getJson('/api/streams/channel/nobody-here/viewers')).status, 404);

        // The channel route reads the same counts (liveCounts) and still gives each stream its places.
        const ch = await getJson('/api/streams/channel/irlstreamer');
        const ls = (ch.body.streams || [])[0];
        assert.ok(ls && ls.viewer_places && ls.viewer_places.places[0].key === 'openvibe', 'the channel page keeps viewer_places');
    } finally {
        server.close();
    }

    // The page, its route, and the dashboard card that builds its link.
    const page = read('public/obs/viewers.html');
    assert.ok(page.includes("q.get('show') === 'platforms'") && page.includes('OVBrands') && page.includes("on('demo', false)"), 'total or each platform, brand logos, a demo for the preview');
    assert.ok(read('server/index.js').includes("sendDocument(res, 'obs/viewers.html')"), 'served at /obs/viewers');
    const dash = read('public/js/dashboard.js');
    assert.ok(dash.includes('/obs/viewers/${user}') && dash.includes("'dash-card-overlay', 'dash-card-viewers'"), 'the dashboard card, in the chat tab');
    assert.ok(read('public/fragments/dashboard.html').includes('id="dash-card-viewers"'), 'its markup');
    // 12-16 (the owner: "their own overlays tab … better tutorial type shit"): the Overlays tab holds every browser
    // source, after a guide with steps per app (OBS Studio, Streamlabs, IRL Pro, others); the Chat tab holds chat.
    const frag = read('public/fragments/dashboard.html');
    assert.ok(frag.includes('data-dtab="overlays"') && frag.includes('id="dash-grid-overlays"'), 'an Overlays tab');
    ['obs', 'slobs', 'irlpro', 'other'].forEach((app) => assert.ok(frag.includes(`class="dash-ovl-steps" data-app="${app}"`), `steps: ${app}`));
    assert.ok(frag.includes('id="dash-card-alerts"') && dash.includes("'/overlay/test-alert'"), 'the alerts overlay, with test alerts');
    assert.match(dash, /chatai: +\['dash-card-vibe', 'dash-aibot-card', 'dash-bench-stream', 'dash-card-chatlogs'\]/, 'the Chat tab holds chat');
    ['font', 'size', 'align', 'shadow', 'label'].forEach((opt) => assert.ok(dash.includes(`q.set('${opt}'`), `the viewer count's ${opt} option`));
    assert.ok(page.includes("font === 'display' || font === 'mono'") && page.includes('|| 36)'), 'font styles and a 36 px default');
    assert.ok(read('public/obs/chat.html').includes("params.get('demo')"), 'the chat preview has sample messages');
    console.log('obs-viewers: the count by place, total or each platform, its page and its dashboard card');
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
