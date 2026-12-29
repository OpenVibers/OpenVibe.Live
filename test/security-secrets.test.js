'use strict';
/**
 * Live's own secrets never leave in a response (roadmap WS-R task 5, the internal-secret class).
 *
 * Boots the real server as a restore-drill instance (test/security-crawl.js) with a sentinel value in
 * every secret environment variable Live reads (the Network OAuth client secret, the internal API
 * keys, Media's webhook/event secrets, the Events and OpenRestream subscription secrets, TURN,
 * PayPal, the admin password, GitHub tokens, the ops webhook) and in every secret site setting an
 * owner can store (GIF, TTS, AI, Twitch/Kick/YouTube, soundboard keys, the Discord and ops
 * webhooks), then walks it with the SDK's route walker (openvibe-sdk/testing crawlRoutes): every GET
 * route Express knows, with and without a query, the pages, the probes (/api/ready,
 * /api/health, /metrics, /release.json) and the error paths (nonsense ids, unknown paths, refused
 * writes with broken bodies) as anonymous, a viewer, a streamer, a global mod, an admin and the
 * site owner. No body or header may contain an environment secret, whoever asks; the stored
 * settings are shown to the site owner only (the settings page is where they are edited), never
 * to an admin who is not the owner. The events Live sends (stream lifecycle, release) and the log
 * lines written while serving all of that may not contain them either.
 *
 *
 * Partitioned across forked worker processes (this file re-execs itself with OV_M3_PART set):
 * each worker seeds and boots its own drill world, runs the sentinel-live controls, and walks every
 * route as its own share of the people (two each), and the parent merges the results and checks
 * that every person was walked and asked the same reads. Every path x every person is still
 * requested once; the split is across cores (the walker, the in-process drill server and its
 * database share one event loop), not a reduction of the matrix.
 *
 *   node test/security-secrets.test.js
 */
const assert = require('assert');
const crawl = require('./security-crawl');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const net = require('net');
const { createRequire } = require('module');
const rootRequire = createRequire(path.join(__dirname, '..', 'package.json'));
const { fork } = require('child_process');

// Partitioned across forked worker processes (see the header comment): each worker runs
// this file with OV_M3_PART set, seeds/boots its own drill world, and checks its slice.
const WORKERS = 3;
const PART = process.env.OV_M3_PART === undefined ? null : Number(process.env.OV_M3_PART);
const OF = Number(process.env.OV_M3_OF || WORKERS);
const slice = (list) => list.filter((_, i) => i % OF === PART);

let failures = 0;
async function check(name, fn) {
    try { await fn(); console.log(`  ✓ ${name}`); } catch (err) { failures++; console.log(`  ✗ ${name}\n    ${String(err.stack || err.message).split('\n').slice(0, 14).join('\n    ')}`); }
}

/** Send to the parent if the IPC channel is still there; never throws when it is already gone. */
function sendSafe(message) {
    try {
        if (!process.connected || typeof process.send !== 'function') return false;
        process.send(message, () => {});
        return true;
    } catch { return false; }
}

/** Report the worker summary to the parent, then disconnect — one exit path even when the parent went away first. */
function sendSummary(summary) {
    return new Promise((resolve) => {
        let settled = false;
        const done = () => {
            if (settled) return;
            settled = true;
            try { process.disconnect(); } catch { /* channel already gone */ }
            resolve();
        };
        try {
            if (!process.connected || typeof process.send !== 'function') return done();
            process.send(summary, () => done());
        } catch { done(); }
    });
}

// Environment secrets: obviously fake, low entropy.
const ENV = {
    JWT_SECRET: 'sentinel-not-a-secret-jwt',
    OV_OAUTH_CLIENT_SECRET: 'sentinel-not-a-secret-oauth-client',
    INTERNAL_API_KEY: 'sentinel-not-a-secret-internal-api-key',
    OV_INTERNAL_KEY: 'sentinel-not-a-secret-ov-internal-key',
    MEDIA_EVENTS_SECRET: 'sentinel-not-a-secret-media-events',
    LIVE_EVENTS_SECRET: 'sentinel-not-a-secret-live-events',
    OPENRE_EVENTS_SECRET: 'sentinel-not-a-secret-openre-events',
    TURN_AUTH_SECRET: 'sentinel-not-a-secret-turn-auth',
    PAYPAL_CLIENT_SECRET: 'sentinel-not-a-secret-paypal',
    ADMIN_PASSWORD: 'sentinel-not-a-secret-admin-password',
    GITHUB_TOKEN: 'sentinel-not-a-secret-github-token',
    GH_TOKEN: 'sentinel-not-a-secret-gh-token',
    OPS_ALERT_WEBHOOK_URL: 'https://hooks.example.test/sentinel-not-a-secret-ops-webhook',
};
// What makes the process production-like (the drill refuses every connection to these anyway).
const PROD_LIKE = {
    NODE_ENV: 'production',
    EVENTS_URL: 'http://127.0.0.1:9',
    MEDIA_URL: 'http://127.0.0.1:9',
    OV_NETWORK_INTERNAL_URL: 'http://127.0.0.1:9',
    OV_COMMUNITY_INTERNAL_URL: 'http://127.0.0.1:9',
    OV_CHAT_INTERNAL_URL: 'http://127.0.0.1:9',
    OV_OAUTH_CLIENT_ID: 'openvibe-live',
    PAYPAL_CLIENT_ID: 'paypal-client-id-public',
};
// Secret site settings (live.site_settings), stored the way the owner's settings page stores them.
const SETTINGS = {
    gif_giphy_api_key: 'sentinel-not-a-secret-giphy',
    gif_tenor_api_key: 'sentinel-not-a-secret-tenor',
    tts_aws_access_key_id: 'sentinel-not-a-secret-aws-id',
    tts_aws_secret_access_key: 'sentinel-not-a-secret-aws-key',
    tts_google_api_key: 'sentinel-not-a-secret-google-tts',
    tts_google_service_account: '{"private_key":"sentinel-not-a-secret-google-sa"}',
    twitch_client_secret: 'sentinel-not-a-secret-twitch',
    kick_client_secret: 'sentinel-not-a-secret-kick',
    youtube_api_key: 'sentinel-not-a-secret-youtube',
    soundboard_101_api_key: 'sentinel-not-a-secret-soundboard',
    discord_webhook_url: 'https://discord.example.test/api/webhooks/1/sentinel-not-a-secret-discord',
    ops_alert_webhook_url: 'https://hooks.example.test/sentinel-not-a-secret-ops-setting',
};
const SETTING_NEEDLES = Object.fromEntries(Object.entries(SETTINGS).map(([k, v]) => [k, v.includes('{') ? 'sentinel-not-a-secret-google-sa' : v]));
const allNeedles = { ...ENV, ...SETTING_NEEDLES };
// The people the walk asks as, split across the workers (each worker walks every route as its own share of them).
const PEOPLE = ['anonymous', 'viewer', 'streamer', 'global mod', 'admin', 'site owner'];
// A request that gets no full answer in this long is one the walk names (a cold first render of the
// home page takes over a second on its own, and the walks of a worker run at once).
const TIMEOUT_MS = 10000;

const SEED = `(async () => {
    const db = require('./server/db/database');
    await db.initDb();
    const S = JSON.parse(process.env.SETTINGS_SEED);
    const mk = async (u, role, owner) => {
        await db.createUser({ username: u, password_hash: 'x', display_name: u, email: u + '@example.test', stream_key: null });
        const id = (await db.get('SELECT id FROM users WHERE username = ?', [u])).id;
        await db.run('UPDATE users SET role = ?, is_owner = ? WHERE id = ?', [role, owner ? 1 : 0, id]);
        await db.ensureChannel(id);
        await db.getDb().prepare("INSERT INTO linked_accounts (user_id, service, service_user_id, service_username) VALUES (?, 'network', ?, ?)").run(id, String(9000 + id), u);
        return id;
    };
    const ids = {
        streamer: await mk('secstreamer', 'streamer'), viewer: await mk('secviewer', 'user'), mod: await mk('secmod', 'global_mod'),
        admin: await mk('secadmin', 'admin'), owner: await mk('secowner', 'admin', true),
    };
    for (const [k, v] of Object.entries(S)) await db.setSetting(k, v);
    await db.setSetting('tts_enabled', '1');
    const ch = await db.getChannelByUserId(ids.streamer);
    ids.channel = ch.id;
    ids.live = Number((await db.createStream({ user_id: ids.streamer, channel_id: ch.id, title: 'Live now', protocol: 'webrtc' })).lastInsertRowid);
    ids.ended = Number((await db.createStream({ user_id: ids.streamer, channel_id: ch.id, title: 'Earlier', protocol: 'webrtc' })).lastInsertRowid);
    await db.endStream(ids.ended);
    await db.run("UPDATE streams SET last_heartbeat = datetime('now') WHERE id = ?", [ids.live]);
    const ev = require('./server/events/stream-events');
    const events = [await ev.envelopeFor('started', ids.live), await ev.envelopeFor('ended', ids.ended),
        require('./server/events/release-events').envelopeFor({ head: 'a'.repeat(40), previous: 'b'.repeat(40), commits: [] })];
    return { ids, events };
})()`;

function hits(text, needles) {
    return Object.entries(needles).filter(([, v]) => v && String(text).includes(v)).map(([k]) => k);
}

async function crawlAsWorker() {
    // Progress heartbeat: the parent kills a worker only after a full stall window with no progress
    // (see runWorkers), so a slow machine under load is never misread as a hung worker.
    const heartbeat = setInterval(() => sendSafe({ progress: Date.now() }), 15000);
    heartbeat.unref?.();
    try {
        return await crawlAsWorkerBody();
    } finally {
        clearInterval(heartbeat);
    }
}

async function crawlAsWorkerBody() {
    const tmp = crawl.tempEnv('secrets');
    const seeded = await crawl.seed(tmp, SEED, { ...PROD_LIKE, ...ENV, NODE_ENV: 'test', SETTINGS_SEED: JSON.stringify(SETTINGS) });
    assert.ok(seeded && seeded.ids, 'seed printed its ids');
    const { ids, events } = seeded;

    console.log('secrets: what Live sends out');
    await check('stream lifecycle and release event envelopes carry no secret (built with every secret set)', () => {
        assert.strictEqual(events.length, 3);
        assert.deepStrictEqual(hits(JSON.stringify(events), { ...ENV, ...SETTING_NEEDLES }), []);
    });

    const keys = crawl.networkKeys(tmp);
    const srv = await crawl.boot(tmp, { ...PROD_LIKE, ...ENV, ...keys.env });
    const bearer = (id, username, role) => ({ Authorization: `Bearer ${keys.sign({ sub: String(9000 + id), id: 9000 + id, username, role })}` });
    const people = {
        anonymous: {},
        viewer: bearer(ids.viewer, 'secviewer', 'user'),
        streamer: bearer(ids.streamer, 'secstreamer', 'streamer'),
        'global mod': bearer(ids.mod, 'secmod', 'global_mod'),
        admin: bearer(ids.admin, 'secadmin', 'admin'),
        'site owner': bearer(ids.owner, 'secowner', 'admin'),
    };

    console.log('secrets: the sentinels are live');
    await check('the site owner\'s settings page shows the stored keys (so a crawl that finds none means something)', async () => {
        const r = await srv.request('GET', '/api/admin/settings', { headers: people['site owner'] });
        assert.strictEqual(r.status, 200, r.text.slice(0, 200));
        assert.ok(r.text.includes(SETTINGS.gif_tenor_api_key), 'owner sees a stored key');
    });
    await check('an admin who is not the owner gets them redacted', async () => {
        const r = await srv.request('GET', '/api/admin/settings', { headers: people.admin });
        assert.strictEqual(r.status, 200, r.text.slice(0, 200));
        assert.ok(!r.text.includes(SETTINGS.gif_tenor_api_key));
        assert.match(r.text, /gif_tenor_api_key/);
    });
    await check('each signed-in person is who the crawl says (GET /api/auth/me)', async () => {
        for (const [who, headers] of Object.entries(people)) {
            if (who === 'anonymous') continue;
            const r = await srv.request('GET', '/api/auth/me', { headers });
            assert.strictEqual(r.status, 200, `${who}: ${r.text.slice(0, 200)}`);
        }
    });

    // Real ids first, then nonsense for the error paths.
    const nonsense = ['-1', '99999999999', "'\"<x>", 'x'.repeat(300), '..%2F..%2Fetc%2Fpasswd'];
    const numeric = [ids.live, ids.streamer, ids.channel, ids.ended, 1, ...nonsense];
    const byName = {
        username: ['secstreamer', ...nonsense], user: ['secstreamer'], userId: [ids.streamer, ...nonsense],
        platform: ['twitch', 'youtube', 'kick', 'nope'], namespace: ['live.site_settings', 'nope'], name: ['whip', 'nope'],
        file: ['x.mp3'], filename: ['x.png', '..%2F..%2F.env'], slug: ['secstreamer'], anonId: ['anon1'], kind: ['user'],
        type: ['vod', 'clip'], metric: ['viewers', 'nope'], ip: ['127.0.0.1'],
    };
    const params = (n) => byName[n] || numeric;
    const query = 'q=secstreamer&provider=tenor&id=%27&limit=-1';
    const pageList = ['/', '/@secstreamer', `/stream/${ids.live}`, '/dashboard', '/admin', '/settings', '/search', '/sitemap.xml',
        '/llms.txt', '/robots.txt', '/metrics', '/api/ready', '/api/health', '/release.json', '/api/nope', '/nope/nope',
        '/.env', '/api/%', '/api/chat/gif/trending', '/api/chat/gif/search'];
    // The site owner may see the stored settings (the settings page is where they are edited); nobody sees an environment secret.
    const secrets = (who) => (who === 'site owner' ? ENV : { ...ENV, ...SETTING_NEEDLES });
    // Error paths of writes, as anonymous and as the admin: a drill refuses them all, and the refusal
    // (like a body-parser error) must not echo anything.
    const brokenWrites = { headers: { 'Content-Type': 'application/json' }, body: '{"broken": ' };
    assert.deepStrictEqual(Object.keys(people), PEOPLE);
    const mine = slice(PEOPLE);
    const site = crawl.pages(srv, pageList);
    const runs = [];
    for (const who of mine) {
        const base = { identities: { [who]: { headers: people[who] } }, secrets, timeoutMs: TIMEOUT_MS };
        runs.push({ ...base, fixtures: { params }, writes: ['anonymous', 'admin'].includes(who) ? brokenWrites : false });
        runs.push({ ...base, fixtures: { params, query }, writes: false });
        runs.push({ ...base, app: site, fixtures: { params }, writes: false });
    }

    const logs = crawl.captureLogs();
    let reports;
    try { reports = await crawl.walk(srv, runs); } finally { logs.stop(); }
    const result = crawl.findings(reports);
    const reads = Object.fromEntries(mine.map((who) => [who, 0]));
    let writes = 0;
    for (const c of reports.flatMap((r) => r.cells)) {
        if (['GET', 'HEAD', 'OPTIONS'].includes(c.method)) reads[c.identity]++;
        else writes++;
    }
    console.log(`secrets: ${result.cells} requests as ${mine.join(' and ')}: ${reports[0].routes.length} routes (GET with and without a query), ${pageList.length} pages and mounts, ${writes} broken writes`);
    console.log(`  (answers: ${JSON.stringify(result.statuses)})`);

    await check('every route, page and write was asked as each person, and every answer was read in full', () => {
        assert.deepStrictEqual(result.unanswered, []);
    });
    await check('no GET route, page, probe or error shows an environment secret to anyone, or a stored key to anyone but the site owner', () => {
        assert.deepStrictEqual(result.leaks.filter((l) => / (GET|HEAD|OPTIONS) /.test(l)), []);
    });
    await check('refused writes with broken bodies echo no secret', () => {
        if (mine.some((who) => ['anonymous', 'admin'].includes(who))) assert.ok(writes > 0, 'the writes were asked');
        assert.deepStrictEqual(result.leaks.filter((l) => !/ (GET|HEAD|OPTIONS) /.test(l)), []);
    });
    await check('no log line written while serving those requests contains a secret', () => {
        const bad = logs.lines.filter((l) => hits(l, allNeedles).length).map((l) => `${hits(l, allNeedles).join(',')}: ${l.slice(0, 200)}`);
        assert.deepStrictEqual(bad, []);
    });

    const badLogs = logs.lines.filter((l) => hits(l, allNeedles).length).map((l) => `${hits(l, allNeedles).join(',')}: ${l.slice(0, 200)}`);
    tmp.cleanup();
    const summary = { failures, leaks: result.leaks, unanswered: result.unanswered, badLogs, reads, writes, statuses: result.statuses };
    await sendSummary(summary);
    process.exit(0);
}

function runWorkers({ stallMs = 280000, spawn } = {}) {
    const spawnOne = spawn || ((i) => fork(__filename, [], { env: { ...process.env, OV_M3_PART: String(i), OV_M3_OF: String(OF) } }));
    const jobs = Array.from({ length: OF }, (_, i) => new Promise((resolve, reject) => {
        const child = spawnOne(i);
        let settled = false;
        let timer = null;
        let lastProgressAt = Date.now();
        // Stall detection, not a total-time budget: a worker under load may legitimately run long, but it
        // heartbeats progress while it works (see crawlAsWorker). Only a full window with no progress —
        // no heartbeat, no summary — is a hang worth SIGKILLing, and the error names the worker and the stall.
        const arm = () => {
            clearTimeout(timer);
            timer = setTimeout(() => {
                if (settled) return;
                settled = true;
                try { child.kill('SIGKILL'); } catch { /* already gone */ }
                reject(new Error(`crawl worker ${i} stalled: no progress for ${stallMs} ms (last progress ${new Date(lastProgressAt).toISOString()})`));
            }, stallMs);
            timer.unref?.();
        };
        arm();
        child.on('message', (m) => {
            if (settled) return;
            if (m && typeof m === 'object' && 'progress' in m && !('totalPaths' in m)) { lastProgressAt = Date.now(); arm(); return; }
            settled = true;
            clearTimeout(timer);
            resolve(m);
        });
        child.on('exit', (code) => { if (!settled) { settled = true; clearTimeout(timer); reject(new Error(`crawl worker ${i} exited ${code} without a result`)); } });
        child.on('error', (e) => { if (!settled) { settled = true; clearTimeout(timer); reject(e); } });
    }));
    return Promise.allSettled(jobs).then((settled) => {
        const bad = settled.find((x) => x.status === 'rejected');
        if (bad) throw bad.reason;
        return settled.map((x) => x.value);
    });
}

async function runParent() {
    const parts = await runWorkers();
    const merged = { leaks: [], unanswered: [], badLogs: [], reads: {}, writes: 0, statuses: {}, failures: 0 };
    for (const p of parts) {
        merged.leaks.push(...p.leaks); merged.unanswered.push(...p.unanswered); merged.badLogs.push(...p.badLogs);
        merged.failures += p.failures; merged.writes += p.writes;
        Object.assign(merged.reads, p.reads);
        for (const [k, v] of Object.entries(p.statuses)) merged.statuses[k] = (merged.statuses[k] || 0) + v;
    }
    console.log(`  (answers: ${JSON.stringify(merged.statuses)}; reads per person: ${JSON.stringify(merged.reads)}; broken writes: ${merged.writes})`);
    assert.strictEqual(merged.failures, 0, 'worker checks failed (see worker output above)');
    // The matrix is counted, not assumed: every person was walked by one worker, and each was asked the same reads.
    assert.deepStrictEqual(Object.keys(merged.reads).sort(), PEOPLE.slice().sort(), 'every person was walked');
    assert.strictEqual(new Set(Object.values(merged.reads)).size, 1, `every person was asked the same reads: ${JSON.stringify(merged.reads)}`);
    assert.ok(merged.writes > 0, 'the broken writes were asked');
    assert.deepStrictEqual(merged.unanswered, []);
    assert.deepStrictEqual(merged.leaks, []);
    assert.deepStrictEqual(merged.badLogs, []);
    console.log('\nsecurity-secrets: all checks passed');
    process.exit(0);
}

module.exports = { runWorkers, sendSummary, sendSafe };

if (require.main === module) {
    (PART === null ? runParent() : crawlAsWorker()).catch((e) => { console.error(e); process.exit(1); });
}
