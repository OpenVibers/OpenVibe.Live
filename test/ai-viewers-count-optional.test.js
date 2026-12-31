'use strict';
// C1218-2115-AIV (the owner): AI viewers count toward a stream's viewer number only when the streamer chooses.
//   - per-channel setting count_ai_viewers defaults to true;
//   - viewer-totals reads it: AI still shows as `ai`, the viewer number excludes it when off;
//   - the AI share stays visible (ai count, and the AI place stays in viewer_places marked counted:false);
//   - the setting is on the streamer's AI viewers panel with the plain label, saved through their own config API;
//   - another signed-in user cannot change the streamer's setting.
//   node --import ./test/helpers/pg-preload.mjs test/ai-viewers-count-optional.test.js
const assert = require('assert');
const fs = require('fs');
const path = require('path');

(async () => {
    const restream = require('../server/streaming/restream-manager');
    const rs = require('../server/integrations/robotstreamer-service');
    const bs = require('../server/streaming/broadcast-server');
    restream.getExternalViewerCountsForUser = async () => ({ total: 3, breakdown: [{ platform: 'twitch', count: 3 }] });
    rs.getRsViewerCount = () => 0;
    rs.chatBridges = new Map();
    rs._activePublish = new Set();
    bs.getViewerCount = () => 0;
    const engine = require('../server/ai/viewers/engine');
    engine.activeViewerCount = (id) => (Number(id) === 9700 ? 12 : 0);
    engine.applyConfigForUser = () => {};

    const db = require('../server/db/database');
    await db.initDb();
    const raw = db.getDb();
    await raw.prepare(`INSERT INTO users (id, username, display_name, stream_key) OVERRIDING SYSTEM VALUE
        VALUES (961, 'aitoggle', 'AI Toggle', ?), (962, 'otherstreamer', 'Other Streamer', ?), (963, 'freshsetting', 'Fresh Setting', ?), (964, 'racesetting', 'Race Setting', ?), (965, 'firstrace', 'First Race', ?), (966, 'foldrace', 'Fold Race', ?)`)
        .run('a'.repeat(32), 'b'.repeat(32), 'c'.repeat(32), 'd'.repeat(32), 'e'.repeat(32), 'f'.repeat(32));
    await db.ensureChannel(961);
    await db.ensureChannel(962);
    const ch = await db.getChannelByUserId(961);
    await raw.prepare(`INSERT INTO streams (id, user_id, channel_id, title, category, protocol, is_live, viewer_count, started_at)
        OVERRIDING SYSTEM VALUE VALUES (9700, 961, ?, 'AI toggle live', 'irl', 'rtmp', 1, 5, ov_now())`).run(ch.id);

    const settings = require('../server/ai/viewers/settings');
    const vt = require('../server/streaming/viewer-totals');
    const { viewerPlaces } = require('../server/streaming/viewer-places');
    const live = { id: 9700, user_id: 961, managed_stream_id: null, viewer_count: 5 };

    assert.strictEqual(settings.SCHEMA.count_ai_viewers.def, true, 'default is counted, as today');
    assert.strictEqual((await settings.getSettings(961)).count_ai_viewers, true, 'default resolved for the channel');
    assert.strictEqual((await settings.updateSettings(963, { count_ai_viewers: false })).count_ai_viewers, false,
        'the setting persists on the first save for a channel with no config row yet');
    const on = await vt.forStream(live);
    assert.deepStrictEqual(on, { native: 5, external: 3, ai: 12, total: 20, complete: true }, 'setting on: total includes AI viewers');

    // The streamer's own panel saves the setting (default on -> off).
    const auth = require('../server/auth/auth');
    const signIn = async (req) => {
        const id = Number(req.headers['x-test-user'] || 0);
        const u = id ? await db.getUserById(id) : null;
        if (u) { req.user = u; req.authSource = 'network'; }
        return u;
    };
    auth.requireAuth = (req, res, next) => { signIn(req).then((u) => (u ? next() : res.status(401).json({ error: 'Authentication required' }))).catch(next); };
    auth.optionalAuth = (req, res, next) => { signIn(req).then(() => next()).catch(next); };

    const express = require('express');
    const http = require('http');
    const app = express();
    app.use(express.json());
    app.use('/api/ai-viewers', require('../server/ai/viewers/routes'));
    app.use('/api/streams', require('../server/streaming/routes'));
    const server = http.createServer(app).listen(0);
    if (!server.listening) await new Promise((r) => server.once('listening', r));
    const call = (method, p, user, body) => new Promise((resolve, reject) => {
        const data = body ? JSON.stringify(body) : null;
        const req = http.request({ port: server.address().port, path: p, method, headers: { 'content-type': 'application/json', ...(user ? { 'x-test-user': String(user) } : {}) } }, (res) => {
            let text = '';
            res.on('data', (c) => { text += c; });
            res.on('end', () => { let json = null; try { json = JSON.parse(text); } catch { /* */ } resolve({ status: res.statusCode, json, text }); });
        });
        req.on('error', reject);
        if (data) req.write(data);
        req.end();
    });
    try {
        const off = await call('PUT', '/api/ai-viewers/config', 961, { settings: { count_ai_viewers: false } });
        assert.strictEqual(off.status, 200, off.text.slice(0, 300));
        assert.strictEqual(off.json.settings.count_ai_viewers, false, 'the streamer can turn counting off');
        assert.deepStrictEqual(await vt.forStream(live), { native: 5, external: 3, ai: 12, total: 8, complete: true },
            'setting off: the viewer number is people + external; the AI share stays in ai');
        assert.strictEqual(await vt.liveTotal([live]), 8, 'site-wide total follows the setting');
        const breakdown = await vt.liveBreakdown([live]);
        assert.deepStrictEqual(breakdown, { native: 5, external: 3, ai: 12, total: 8 },
            'site-wide breakdown keeps the AI share visible without counting it');
        assert.strictEqual(breakdown.aiIncluded, 0, 'the included AI count is carried separately for the hero disclosure');
        assert.strictEqual(breakdown.sampleTotal, 20, 'the analytics sample total keeps people + external + all AI');
        assert.deepStrictEqual(await vt.liveSampleTotals([live]), { total: 20, ai: 12 },
            'the five-minute sample gets viewers = 20 and ai = 12 so watch hours subtract AI once');
        const rows = [{ ...live }];
        await vt.attach(rows);
        assert.deepStrictEqual([rows[0].viewer_count, rows[0].external_viewer_count, rows[0].ai_viewer_count, rows[0].total_viewer_count, rows[0].ai_counted],
            [5, 3, 12, 8, false], 'attached rows keep the AI count and exclude it from the total');
        assert.deepStrictEqual(rows[0].viewer_counts, { native: 5, external: 3, ai: 12, total: 8 });
        const places = viewerPlaces({ native: 5, ai: 12, platforms: [{ platform: 'twitch', name: 'Twitch', count: 3, url: null }], countAi: false });
        assert.deepStrictEqual(places.places.map((p) => [p.key, p.count, p.counted]), [['openvibe', 5, undefined], ['ai', 12, false], ['twitch', 3, undefined]],
            'the AI place stays listed and is marked not counted');
        assert.strictEqual(places.total, 8, 'viewer_places total excludes the uncounted AI place');

        // The public channel and overlay answers read the same setting and still show the AI share.
        const chan = await call('GET', '/api/streams/channel/aitoggle?pollOnly=1');
        assert.strictEqual(chan.status, 200, chan.text.slice(0, 300));
        const chLive = (chan.json.streams || []).find((s) => Number(s.id) === 9700);
        assert.ok(chLive, 'channel answer carries the live stream');
        assert.strictEqual(Number(chLive.ai_viewer_count), 12, 'channel still reports the AI viewers');
        assert.strictEqual(Number(chLive.total_viewer_count), 8, 'channel total excludes uncounted AI');
        assert.strictEqual(chLive.ai_counted, false);
        assert.ok(chLive.viewer_places.places.some((p) => p.key === 'ai' && Number(p.count) === 12 && p.counted === false), 'channel places keep AI visible, uncounted');
        assert.strictEqual(Number(chLive.viewer_places.total), 8);
        const overlay = await call('GET', '/api/streams/channel/aitoggle/viewers');
        assert.strictEqual(overlay.status, 200, overlay.text.slice(0, 300));
        assert.strictEqual(Number(overlay.json.total), 8);
        assert.ok(overlay.json.places.some((p) => p.key === 'ai' && Number(p.count) === 12 && p.counted === false), 'overlay keeps the AI place visible');

        // A non-owner cannot change this channel's setting: their PUT only writes their own channel.
        const other = await call('PUT', '/api/ai-viewers/config', 962, { user_id: 961, settings: { count_ai_viewers: true } });
        assert.strictEqual(other.status, 200, other.text.slice(0, 300));
        assert.strictEqual((await settings.getSettings(961)).count_ai_viewers, false, 'the streamer setting is unchanged by another user');
        assert.deepStrictEqual(await vt.forStream(live), { native: 5, external: 3, ai: 12, total: 8, complete: true }, 'totals unchanged after another user save');
        const anon = await call('PUT', '/api/ai-viewers/config', 0, { settings: { count_ai_viewers: true } });
        assert.strictEqual(anon.status, 401, 'signed-out callers cannot change it');
        assert.strictEqual((await settings.getSettings(961)).count_ai_viewers, false);

        // Overlapping settings saves merge atomically under the row lock; independent keys both survive.
        {
            await Promise.all([
                settings.updateSettings(964, { count_ai_viewers: false }),
                settings.updateSettings(964, { roster_size: 7 }),
                db.mergeChannelAiConfigSettings(964, async (current) => ({ ...current, channel_memory: 'remembered bits' })),
            ]);
            const raced = await settings.getSettings(964);
            assert.strictEqual(raced.count_ai_viewers, false, 'the opt-out survives overlapping saves');
            assert.strictEqual(raced.roster_size, 7, 'the roster save survives too');
            assert.strictEqual(raced.channel_memory, 'remembered bits', 'the memory fold save survives as well');
        }

        // Concurrent first saves both land without a unique-insert 500, and a count save beside a column save survives.
        {
            const rows = await Promise.all([
                db.upsertChannelAiConfig(965, { enabled: 1 }),
                db.upsertChannelAiConfig(965, { enabled: 1 }),
                settings.updateSettings(965, { count_ai_viewers: false }),
            ]);
            assert.ok(rows.every(Boolean), 'both concurrent first saves resolved');
            const firstRaced = await settings.getSettings(965);
            assert.strictEqual(firstRaced.count_ai_viewers, false, 'the concurrent settings first save persisted');
            assert.strictEqual(Number((await db.getChannelAiConfig(965)).enabled), 1, 'the column first save persisted beside it');
        }

        // A fold stopped while waiting for the settings row lock rechecks after the lock and writes no memory.
        {
            const aiRun = require('../server/ai/viewers/ai-run');
            const prevRun = aiRun.viewerRun;
            const foldPath = require.resolve('../server/ai/viewers/fold');
            const cachedFold = require.cache[foldPath];
            aiRun.viewerRun = async () => ({ output: { memories: [], channel_memory: 'must not persist' }, cost: 0, usage: { input: 1, output: 1 } });
            delete require.cache[foldPath];
            const fold = require(foldPath);
            let alive = true;
            const origMerge = db.mergeChannelAiConfigSettings;
            db.mergeChannelAiConfigSettings = async (u, mutate) => { alive = false; return await origMerge(u, mutate); };
            try {
                await db.upsertChannelAiConfig(966, {});
                const worker = { userId: 966, bots: [{ id: 'botf', username: 'botf', brain_json: '{}', msg_count: 1 }],
                    botLines: new Map([['botf', ['one', 'two', 'three']]]), settings: {} };
                await fold.foldAll(worker, { provider: null, guard: async () => alive });
                const cfg = await db.getChannelAiConfig(966);
                assert.ok(!String(cfg.settings_json).includes('must not persist'), 'a fold stopped while waiting for the row lock does not write memory');
            } finally {
                db.mergeChannelAiConfigSettings = origMerge;
                aiRun.viewerRun = prevRun;
                if (cachedFold) require.cache[foldPath] = cachedFold; else delete require.cache[foldPath];
            }
        }

        // The streamer turns it back on through their own panel API.
        const onAgain = await call('PUT', '/api/ai-viewers/config', 961, { settings: { count_ai_viewers: true } });
        assert.strictEqual(onAgain.status, 200, onAgain.text.slice(0, 300));
        assert.strictEqual(onAgain.json.settings.count_ai_viewers, true);
        assert.deepStrictEqual(await vt.forStream(live), { native: 5, external: 3, ai: 12, total: 20, complete: true }, 'setting on again includes AI');
    } finally {
        server.close();
    }

    // The streamer's AI viewers panel carries the setting with the plain label.
    const ui = fs.readFileSync(path.join(__dirname, '..', 'public/js/ai-viewers.js'), 'utf8');
    assert.ok(ui.includes("count_ai_viewers: 'Count AI viewers in my viewer number'"), 'dashboard panel label');
    assert.ok(/GROUPS = \[[\s\S]*'behaviour'[\s\S]*'count_ai_viewers'/.test(ui), 'the setting is rendered in the settings groups');
    assert.ok(ui.includes("<b>Count AI viewers in my viewer number</b>"), 'broadcast panel label');
    assert.ok(ui.includes("aivSet('count_ai_viewers'"), 'the control saves the setting');

    // The home hero says only the included AI count is included; raw AI still shows in the · N AI share.
    const homeJs = fs.readFileSync(path.join(__dirname, '..', 'public/js/app-home.js'), 'utf8');
    const helperSrc = /\nfunction _homeWatchTitle\([\s\S]*?\n\}/.exec(homeJs);
    const wordsSrc = /\nfunction _homeAiCountWords\([\s\S]*?\n\}/.exec(homeJs);
    assert.ok(helperSrc && wordsSrc, 'the home hero title helper and its AI words exist');
    const vm = require('vm');
    const hctx = { Number, Math };
    vm.createContext(hctx);
    vm.runInContext(wordsSrc[0], hctx);
    vm.runInContext(helperSrc[0], hctx);
    assert.strictEqual(hctx._homeWatchTitle(12, 12), 'Viewers watching right now · includes 12 AI viewers');
    assert.strictEqual(hctx._homeWatchTitle(12, 0), 'Viewers watching right now · 12 AI viewers not counted');
    assert.strictEqual(hctx._homeWatchTitle(12, 4), 'Viewers watching right now · includes 4 of 12 AI viewers');
    assert.ok(homeJs.includes('aiViewersIncludedNow'), 'initial and refreshed hero labels read the included count');
    assert.ok(!/tip\.title = `Viewers watching right now\$\{aiNow > 0 \? ` · includes \$\{aiNow\}/.test(homeJs), 'refreshed tooltip no longer uses raw AI as included');
    assert.ok(homeJs.includes('_baselineDeltaHTML(stats.viewersAnalyticsNow ?? stats.viewersNow, CC.viewersAvg24h, CC.viewersPeak24h'), 'initial hero baseline compares the analytics total');
    assert.ok(homeJs.includes("['viewersNow', d.viewersAnalyticsNow ?? d.viewersNow, cc.viewersAvg24h, cc.viewersPeak24h, d.viewersNow]"), 'refreshed hero baseline compares the analytics total');
    const homeRoutesSrc = fs.readFileSync(path.join(__dirname, '..', 'server/home/routes.js'), 'utf8');
    assert.ok(homeRoutesSrc.includes('viewersAnalyticsNow = Number.isFinite(b.sampleTotal) ? b.sampleTotal : b.total'), 'hero stats carry the analytics comparison total separately');
    assert.ok(homeRoutesSrc.includes('viewersAnalyticsNow: s.viewersAnalyticsNow'), 'stats-live returns the analytics comparison total');
    // Like-for-like comparison: 8 people + 12 excluded AI is 20 for analytics; against a 20 average it is flat, not -60%.
    const fnSource = (name) => {
        const startIdx = homeJs.indexOf(`function ${name}(`);
        assert.ok(startIdx >= 0, name);
        let i = homeJs.indexOf('{', startIdx), depth = 0;
        for (; i < homeJs.length; i++) { if (homeJs[i] === '{') depth++; else if (homeJs[i] === '}' && --depth === 0) break; }
        return homeJs.slice(startIdx, i + 1);
    };
    const baseline = new Function('_fmtCount', 'esc',
        `${['_heroHalf', '_heroPairHTML', '_baselineDeltaHTML'].map(fnSource).join('\n')}; return _baselineDeltaHTML;`)((n) => String(n), (s) => String(s));
    const compared = baseline(20, 20, 30, '24h', 8);
    assert.match(compared, /is-flat"><i><\/i>0%/, 'hero compares the analytics total with its baseline like for like');
    assert.match(compared, /title="8 right now \(20 with all AI viewers\) · 20 on average over the last 24h · peak 30"/,
        'hero names the displayed opt-out total and the analytics comparison total');
    console.log('ai-viewers-count-optional: totals on/off, the AI share visible, the panel label and owner-only change pass');
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
