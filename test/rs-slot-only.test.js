/**
 * RobotStreamer is configured per stream slot only.
 *
 *  - A stream uses its slot's robotstreamer_integrations row and nothing else. An account-level
 *    row (no managed_stream_id, 5 of 8 in production before scripts/rs-integrations-to-slots.js)
 *    is logged and skipped, never used and never a crash: the old fallback sent every slot
 *    without its own row to the same robot.
 *  - validate / login / save / remove need a slot (400 without one); GET without a slot answers
 *    only the passthrough capability, never the account-level row; no account-level row is
 *    written any more.
 *  (scripts/rs-integrations-to-slots.js, tested in rs-integrations-to-slots.test.js, moves the
 *  account-level rows onto slots before this ships.)
 *
 *   node test/rs-slot-only.test.js
 */
'use strict';
const assert = require('assert');
const http = require('http');

process.env.NODE_ENV = 'test';
const quiet = console.log;
const warnings = [];
console.log = () => {};
console.warn = (...a) => { warnings.push(a.join(' ')); };

const db = require('../server/db/database');
(async () => {
await db.initDb();
const raw = db.getDb();

const auth = require('../server/auth/auth');
const signIn = async (req) => {
    const id = Number(req.headers['x-test-user'] || 0);
    const u = id ? await db.getUserById(id) : null;
    if (u) { req.user = u; req.authSource = 'network'; }
    return u;
};
auth.requireAuth = (req, res, next) => { signIn(req).then((u) => u ? next() : res.status(401).json({ error: 'Authentication required' })).catch(next); };

const addUser = async (id, name) => await raw.prepare(`INSERT INTO users (id, username, display_name, email, password_hash, role) OVERRIDING SYSTEM VALUE VALUES (?, ?, ?, ?, 'x', 'streamer')`).run(id, name, name, `${name}@x`);
const slot = async (userId, slug) => Number((await raw.prepare('INSERT INTO managed_streams (user_id, slug, title, stream_key) VALUES (?, ?, ?, ?) RETURNING id').run(userId, slug, slug, `key-${userId}-${slug}`)).lastInsertRowid);
const rsRow = async (userId, slotId, fields = {}) => Number((await raw.prepare(
    `INSERT INTO robotstreamer_integrations (user_id, managed_stream_id, enabled, token, robot_id, stream_name, chat_url)
     VALUES (?, ?, ?, ?, ?, ?, ?) RETURNING id`).run(userId, slotId, fields.enabled ?? 1, fields.token ?? 'tok', fields.robot_id ?? null, fields.stream_name ?? null, 'wss://chat.example')).lastInsertRowid);
const accountRow = async (userId) => await raw.prepare('SELECT * FROM robotstreamer_integrations WHERE user_id = ? AND managed_stream_id IS NULL').get(userId);

// User 1 has three slots (like production's user 1: slots 1/60/85), an enabled account-level row
// and robot 777 configured on slot "second" only.
await addUser(1, 'alex');
const a1 = await slot(1, 'main'), a2 = await slot(1, 'second'), a3 = await slot(1, 'third');
const r1 = await rsRow(1, null, { robot_id: '777', stream_name: 'Robot' });
const r1slot = await rsRow(1, a2, { robot_id: '777' });
// User 2 owns slot b1 (for the ownership check).
await addUser(2, 'solo');
const b1 = await slot(2, 'only');

let server;
(async () => {
    // ── Runtime: slot-only, account rows skipped (not crashing) ──────────────────────
    const rs = require('../server/integrations/robotstreamer-service');
    assert.strictEqual((await db.getRobotStreamerIntegrationForStream(1, a2)).id, r1slot, 'a slot uses its own row');
    assert.strictEqual(await db.getRobotStreamerIntegrationForStream(1, a1), null, 'a slot without a row does NOT fall back to the account-level row');
    assert.strictEqual(await db.getRobotStreamerIntegrationForStream(1, null), null, 'a slot-less stream gets no RobotStreamer');
    assert.strictEqual(warnings.filter((w) => /account-level RobotStreamer row/.test(w)).length, 1, 'the unmigrated row is logged once per user');
    assert.ok(warnings.some((w) => w.includes(`(${r1})`) && w.includes('rs-integrations-to-slots')), 'the log names the row and the script');
    assert.strictEqual(await rs.getIntegrationForStream({ id: 1, user_id: 1, managed_stream_id: a3 }), null);
    assert.strictEqual(await rs.startForStream({ id: 99, user_id: 1, managed_stream_id: a1, protocol: 'webrtc' }), null, 'going live on a slot without a row starts nothing');
    assert.strictEqual(await rs.refreshIntegration(1, null), null, 'no account-level refresh');
    await assert.rejects(db.upsertRobotStreamerIntegration(1, { enabled: 1 }, null), /stream slot/, 'no account-level row is written');
    await assert.rejects(rs.upsertIntegration(1, { enabled: 1 }, null), /stream slot/);

    // ── Routes ───────────────────────────────────────────────────────────────────────
    const validateConfiguration = rs.validateConfiguration;
    rs.robotPageLoad = async () => { throw new Error('Synthetic initial roster unavailable'); };
    rs.validateConfiguration = async ({ token, robotInput }) => {
        if (!token) throw new Error('RobotStreamer token is required');
        return { fields: { token, robot_id: String(robotInput), stream_name: `Robot ${robotInput}`, last_validated_at: new Date().toISOString() }, availableRobots: [{ robot_id: String(robotInput), viewers: 3 }] };
    };
    const express = require('express');
    const app = express();
    app.use(express.json());
    app.use('/api/robotstreamer', require('../server/integrations/routes'));
    server = http.createServer(app);
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const call = (method, p, user, body) => new Promise((resolve, reject) => {
        const data = body ? JSON.stringify(body) : null;
        const req = http.request({ hostname: '127.0.0.1', port: server.address().port, path: p, method, headers: { 'content-type': 'application/json', 'x-test-user': String(user) } }, (res) => {
            let text = '';
            res.on('data', (c) => { text += c; });
            res.on('end', () => { let json = null; try { json = JSON.parse(text); } catch { /* */ } resolve({ status: res.statusCode, json }); });
        });
        req.on('error', reject);
        if (data) req.write(data);
        req.end();
    });

    let r = await call('GET', '/api/robotstreamer/integration', 1);
    assert.strictEqual(r.status, 200);
    assert.strictEqual(r.json.exists, false, 'GET without a slot does not return the account-level row');
    assert.strictEqual(r.json.integration.robot_id, '', 'the account-level robot is not shown as if it applied');
    assert.deepStrictEqual(r.json.integration.available_robots, [], 'N−1 reads an array without a slot');
    assert.ok('passthrough' in r.json.integration, 'GET without a slot still says whether the server relays the video');
    r = await call('GET', `/api/robotstreamer/integration?managed_stream_id=${a2}`, 1);
    assert.strictEqual(r.json.exists, true);
    assert.strictEqual(r.json.integration.robot_id, '777');

    for (const id of [a1, a3]) {
        r = await call('GET', `/api/robotstreamer/integration?managed_stream_id=${id}`, 1);
        assert.deepStrictEqual([r.json.exists, r.json.integration.available_robots], [false, []], 'N−1 reads an array on an unconfigured owned slot');
    }

    for (const [method, p, body] of [
        ['POST', '/api/robotstreamer/integration/validate', { robot_input: '777' }],
        ['POST', '/api/robotstreamer/integration/login', { user_name: 'u', password: 'p' }],
        ['PUT', '/api/robotstreamer/integration', { enabled: true, token: 't', robot_input: '1' }],
        ['DELETE', '/api/robotstreamer/integration', null],
    ]) {
        r = await call(method, p, 1, body);
        assert.strictEqual(r.status, 400, `${method} ${p} without a slot is refused`);
        assert.match(r.json.error, /stream slot/);
    }
    // The old validate-without-slot path read the account token; with a slot it uses only the slot's.
    r = await call('POST', '/api/robotstreamer/integration/validate', 1, { robot_input: '888', managed_stream_id: a1 });
    assert.strictEqual(r.status, 400, 'slot a1 has no token of its own, and the account token is not borrowed');
    r = await call('POST', '/api/robotstreamer/integration/validate', 1, { robot_input: '777', managed_stream_id: a2 });
    assert.strictEqual(r.status, 200);
    assert.strictEqual(r.json.integration.managed_stream_id, a2);
    r = await call('PUT', '/api/robotstreamer/integration', 1, { enabled: true, token: 'fresh', robot_input: '888', managed_stream_id: a1 });
    assert.strictEqual(r.status, 200);
    assert.strictEqual((await db.getRobotStreamerIntegrationBySlot(1, a1)).robot_id, '888', 'saving with a slot writes that slot\'s row');
    assert.strictEqual((await accountRow(1)).robot_id, '777', 'and leaves the account-level row alone');
    r = await call('PUT', '/api/robotstreamer/integration', 1, { enabled: true, robot_input: '1', managed_stream_id: b1 });
    assert.strictEqual(r.status, 403, 'another user\'s slot is refused');
    // Exercise the actual login service and mounted route. Only RobotStreamer's replies are stubbed.
    const loginPath = '/api/robotstreamer/integration/login';
    const loginBody = { user_name: 'robot-owner', password: 'fixture-password', managed_stream_id: a2 };
    rs.validateConfiguration = validateConfiguration;
    await db.upsertRobotStreamerIntegration(1, { owner_id: '42', owner_name: 'robot-owner' }, a2);
    let settings = [JSON.stringify({ robot_id: 31 }), { robot_id: 32 }, { robot_id: 33 }];
    let pageReads = 0;
    let directoryUnavailable = false;
    let heldLogin;
    let loginStarted;
    rs._rsApiPost = async (path, input) => {
        if (path === '/v1/login') {
            if (input.user_name === 'old-account') {
                return new Promise(resolve => {
                    heldLogin = () => resolve({ status: 'ok', token: 'old-fixture', user_name: 'old-account', user_id: 98 });
                    loginStarted();
                });
            }
            const owner = input.user_name === 'robot-owner';
            return { status: 'ok', token: owner ? 'fixture-token' : 'second-fixture', user_name: input.user_name, user_id: owner ? 42 : 84 };
        }
        if (path === '/v1/get_user_settings') {
            if (settings === null) throw new Error('settings unavailable');
            return { robots: settings, stream_key: 'fixture-stream-key' };
        }
        throw new Error('Unexpected RobotStreamer route');
    };
    rs.robotPageLoad = async () => {
        pageReads++;
        if (directoryUnavailable) throw new Error('directory unavailable');
        return { title_data: { owner_id: '42', owner_name: 'robot-owner' }, robots: [{ robots: [
            { robot_id: 31, status: 'offline', viewers: 0 },
            { robot_id: 32, status: 'online', viewers: 8 },
            { robot_id: 99, status: 'online', viewers: 10 },
        ] }] };
    };
    assert.strictEqual((await call('POST', loginPath, 0, loginBody)).status, 401);
    assert.strictEqual((await call('POST', loginPath, 2, loginBody)).status, 403);
    assert.strictEqual((await call('POST', loginPath, 1, { ...loginBody, password: '' })).status, 400);
    r = await call('POST', loginPath, 1, loginBody);
    assert.strictEqual(r.status, 200);
    assert.deepStrictEqual(r.json.available_robots.map(({ robot_id, status, viewers }) => [robot_id, status, viewers]),
        [['31', 'offline', 0], ['32', 'online', 8], ['33', 'unknown', null]]);
    assert.strictEqual(pageReads, 1, 'one directory lookup for the entire account');
    assert.strictEqual(r.json.integration.robot_id, '777', 'login retains the slot target missing from this list');
    assert.ok(!/fixture-(token|password|stream-key)/.test(JSON.stringify(r.json)));
    const getPath = `/api/robotstreamer/integration?managed_stream_id=${a2}`;
    const reopened = await call('GET', getPath, 1);
    assert.deepStrictEqual(reopened.json.integration.available_robots, r.json.available_robots, 'reopen and sign-in share only the account robots');
    const validated = await call('POST', '/api/robotstreamer/integration/validate', 1,
        { managed_stream_id: a2, robot_input: '32' });
    assert.strictEqual(validated.status, 200);
    assert.deepStrictEqual(validated.json.integration.available_robots, r.json.available_robots);
    settings = [{ robot_id: 32 }];
    directoryUnavailable = true;
    r = await call('POST', loginPath, 1, loginBody);
    assert.strictEqual(r.json.available_robots[0].status, 'unknown');
    assert.strictEqual(r.json.integration.robot_id, '777', 'a partial list of one cannot reassign an existing slot');
    assert.strictEqual((await db.getRobotStreamerIntegrationBySlot(1, a2)).robot_id, '777');
    r = await call('PUT', '/api/robotstreamer/integration', 1, { managed_stream_id: a2, mirror_chat: false });
    assert.strictEqual(r.json.integration.robot_id, '777', 'saving preferences retains the unlisted robot');
    assert.strictEqual(r.json.integration.mirror_chat, false);
    settings = [];
    r = await call('POST', loginPath, 1, loginBody);
    assert.deepStrictEqual([r.json.robot_list_available, r.json.available_robots], [true, []]);
    settings = null;
    r = await call('POST', loginPath, 1, loginBody);
    assert.deepStrictEqual([r.json.robot_list_available, r.json.available_robots], [false, []]);
    const offlineList = await call('GET', getPath, 1);
    assert.strictEqual(offlineList.json.integration.robot_list_available, false);
    assert.strictEqual(offlineList.json.integration.robot_id, '777');

    const previousStarted = new Promise(resolve => { loginStarted = resolve; });
    const previous = call('POST', loginPath, 1, { ...loginBody, user_name: 'old-account' });
    await previousStarted;
    settings = [{ robot_id: 82 }, { robot_id: 83 }];
    const relink = await call('POST', loginPath, 1, { ...loginBody, user_name: 'new-account' });
    assert.deepStrictEqual(
        [relink.json.integration.owner_id, relink.json.integration.robot_id, relink.json.integration.chat_url],
        ['84', '', ''], 'relink clears the former account’s robot and endpoints');
    heldLogin();
    assert.strictEqual((await previous).status, 409, 'a delayed sign-in cannot overwrite a newer one');
    assert.strictEqual((await db.getRobotStreamerIntegrationBySlot(1, a2)).owner_id, '84');
    const foreignRobot = await call('PUT', '/api/robotstreamer/integration', 1,
        { managed_stream_id: a2, robot_input: '777' });
    assert.strictEqual(foreignRobot.status, 400, 'the new account cannot save the former target');

    // Only the provider doubles know whether a submitted opaque credential owns a robot.
    // The visible robot-page owner is a hint; it must not confirm a token by itself.
    // Each scenario below starts cold: an empty sign-in bucket (10 a minute per person) and no
    // robot list cached (5 minutes), so every case's provider reads are its own.
    const freshRs = () => require('../server/integrations/routes')._resetRobotStreamerLimits();
    freshRs();
    const base = '/api/robotstreamer/integration';
    const target = (id, token) => ({ managed_stream_id: a3, robot_input: String(id), ...(token ? { token } : {}) });
    let rosterReads = 0, targetPageReads = 0, holdSettings, holdPage, explicitFailure = false;
    let ownerRobots = [31, 32], mode = 'ready';
    const deferred = () => {
        let start, release;
        const started = new Promise(resolve => { start = resolve; });
        const waiting = new Promise(resolve => { release = resolve; });
        return { start, started, waiting, release };
    };
    rs.robotPageLoad = async (_credential, id, { signal } = {}) => {
        targetPageReads++;
        if (holdPage) {
            assert.ok(signal, 'optional provider work carries a deadline');
            holdPage.start();
            await holdPage.waiting;
        }
        const sameAccount = id !== '71';
        return {
            status: 'ok', title_data: { owner_id: sameAccount ? '42' : '71', owner_name: sameAccount ? 'robot-owner' : 'other-owner',
                robot_name: `Robot ${id}` },
            control_service: { host: 'test.invalid', port: 443 },
            robots: [{ robots: [{ robot_id: 31, status: 'online', viewers: 4 }] }],
        };
    };
    rs._rsApiPost = async (path, args, { signal } = {}) => {
        assert.strictEqual(path, '/v1/get_user_settings');
        rosterReads++;
        if (holdSettings) {
            assert.ok(signal, 'both provider reads share the GET deadline');
            holdSettings.start();
            await holdSettings.waiting;
        }
        if (mode === 'down') throw new Error('synthetic roster unavailable');
        const valid = args.user_name === 'robot-owner' && ['opaque-initial', 'opaque-updated'].includes(args.token);
        const robots = valid ? ownerRobots.map(id => ({ robot_id: id })) : [];
        return { status: !valid || explicitFailure ? 'failed' : 'ok', robots };
    };
    for (const [id, now] of [[71, 'ready'], [31, 'down']]) {
        mode = now;
        const refused = await call('PUT', base, 1, target(id, 'opaque-initial'));
        assert.strictEqual(refused.status, 400, 'new configuration needs confirmed ownership before it can be saved');
        assert.ok(!await db.getRobotStreamerIntegrationBySlot(1, a3), 'refused Save does not create a row');
    }
    mode = 'ready';
    let verdict = await call('POST', base + '/validate', 1, target(31, 'opaque-initial'));
    assert.strictEqual(verdict.status, 200, 'new opaque cookie validates by token-verified provider membership');
    assert.ok(!await db.getRobotStreamerIntegrationBySlot(1, a3), 'Validate is not Save');
    verdict = await call('PUT', base, 1, { ...target(31, 'opaque-initial'), enabled: true });
    assert.deepStrictEqual([verdict.status, verdict.json.integration.robot_id, verdict.json.integration.owner_name], [200, '31', 'robot-owner']);
    assert.ok(!JSON.stringify(verdict.json).includes('opaque-initial'));
    for (const credential of [undefined, 'opaque-updated']) {
        freshRs();
        for (const [id, currentMode, hasError] of [[71, 'ready', false], [32, 'down', false], [32, 'ready', true]]) {
            mode = currentMode;
            explicitFailure = hasError;
            for (const [method, path] of [['POST', base + '/validate'], ['PUT', base]]) {
                verdict = await call(method, path, 1, target(id, credential));
                assert.strictEqual(verdict.status, 400, `${method} requires provider evidence, not a visible robot page`);
                const saved = await db.getRobotStreamerIntegrationBySlot(1, a3);
                assert.deepStrictEqual([saved.robot_id, saved.token], ['31', 'opaque-initial']);
            }
        }
        mode = 'ready';
        explicitFailure = false;
        verdict = await call(credential ? 'PUT' : 'POST', credential ? base : base + '/validate', 1, target(32, credential));
        assert.strictEqual(verdict.status, 200, 'saved or changed legitimate opaque credential can select another owned robot');
        assert.strictEqual(verdict.json.integration.robot_id, '32');
    }
    ownerRobots = Array.from({ length: 101 }, (_, i) => 1000 + i);
    verdict = await call('POST', base + '/validate', 1, target(1100));
    assert.strictEqual(verdict.status, 200, 'Advanced selection works beyond the visible 100 verified account robots');
    assert.ok(verdict.json.integration.available_robots.some(row => row.robot_id === '1100'));

    const baseGet = `${base}?managed_stream_id=${a3}`;
    const snapshot = (res) => {
        assert.strictEqual(res.status, 200);
        assert.deepStrictEqual([res.json.exists, res.json.integration.enabled, res.json.integration.has_token,
            res.json.integration.robot_id, res.json.integration.owner_name], [true, true, true, '32', 'robot-owner']);
        assert.ok(!JSON.stringify(res.json).includes('opaque-updated'));
    };
    const savedTarget = row => [row.token, row.robot_id, row.owner_id, row.owner_name, row.stream_name,
        row.chat_url, row.control_url, row.rtc_sfu_url, row.last_validated_at];
    const savePreferences = async (label, targetFields, enabled, mirror_chat, before) => {
        const saved = await db.getRobotStreamerIntegrationBySlot(1, a3);
        const result = await call('PUT', base, 1, { managed_stream_id: a3, enabled, mirror_chat, ...targetFields });
        assert.deepStrictEqual([result.status, result.json?.integration?.enabled, result.json?.integration?.mirror_chat],
            [200, enabled, mirror_chat], label);
        assert.deepStrictEqual([targetPageReads, rosterReads], before, label + ': no provider reads');
        assert.deepStrictEqual(result.json.integration.available_robots, [], label);
        assert.strictEqual(result.json.integration.robot_list_available, null, label);
        const current = await db.getRobotStreamerIntegrationBySlot(1, a3);
        assert.deepStrictEqual([!!current.enabled, !!current.mirror_chat], [enabled, mirror_chat], label);
        assert.deepStrictEqual(savedTarget(current), savedTarget(saved), label + ': preserves verified target');
    };
    for (const [caseName, robotIds, isDown, expected] of [
        ['timely', [31, 32], false, [true, ['31', '32']]],
        ['partial', [31], false, [true, ['31']]],
        ['empty', [], false, [true, []]],
        ['unavailable', [], true, [false, []]],
    ]) {
        freshRs();
        ownerRobots = robotIds;
        mode = isDown ? 'down' : 'ready';
        const before = rosterReads;
        const bare = await call('GET', baseGet + '&settings_only=1', 1);
        snapshot(bare);
        assert.deepStrictEqual([bare.json.integration.robot_list_available, bare.json.integration.available_robots], [null, []], caseName);
        assert.strictEqual(rosterReads, before, 'saved settings do not call the provider');
        const full = await call('GET', baseGet, 1);
        snapshot(full);
        assert.deepStrictEqual([full.json.integration.robot_list_available, full.json.integration.available_robots.map(robot => robot.robot_id)], expected, caseName);
        const providerReads = [targetPageReads, rosterReads];
        await savePreferences(caseName + ' Broadcaster disable', { robot_input: '32', token: '' }, false, true, providerReads);
        await savePreferences(caseName + ' Broadcaster enable', { robot_input: '32', token: '' }, true, true, providerReads);
        await savePreferences(caseName + ' Broadcaster mute', { robot_input: '32', token: '' }, true, false, providerReads);
        await savePreferences(caseName + ' Studio omits unchanged robot', {}, false, false, providerReads);
        await savePreferences(caseName + ' older client sends robot_id', { robot_id: 32 }, true, false, providerReads);
        await savePreferences(caseName + ' existing picker URL form',
            { robot_input: 'https://robotstreamer.example/robot/32' }, true, true, providerReads);
        await savePreferences(caseName + ' saved target via legacy slot URL and numeric alias',
            { robot_input: '/robot/32?view=1', robot_id: 32 }, true, true, providerReads);
    }
    // Release each optional provider stage only after the immediate settings route answers.
    // Any regression that tries the provider for settings-only instead will hit this short assertion timeout.
    const within = async (request) => {
        let timer;
        try {
            return await Promise.race([request, new Promise((_, reject) => {
                timer = setTimeout(() => reject(new Error('saved settings waited for optional roster')), 1000);
            })]);
        } finally { clearTimeout(timer); }
    };
    mode = 'ready';
    ownerRobots = [31];
    for (const phase of ['settings', 'availability']) {
        freshRs();
        const gate = deferred();
        if (phase === 'settings') holdSettings = gate;
        else holdPage = gate;
        const full = call('GET', baseGet, 1);
        await within(gate.started);
        try {
            const bare = await within(call('GET', baseGet + '&settings_only=1', 1));
            snapshot(bare);
            assert.deepStrictEqual(bare.json.integration.available_robots, []);
            const providerReads = [targetPageReads, rosterReads];
            await within(savePreferences('independent of held optional ' + phase,
                { robot_input: '32', token: '' }, false, false, providerReads));
            await within(savePreferences('still independent of held optional ' + phase,
                { robot_id: '32' }, true, true, providerReads));
        } finally { gate.release(); }
        snapshot(await full);
        holdSettings = holdPage = null;
    }

    // Echoing the saved target is not an ownership change. An explicit token, including
    // one submitted with the same target, still has to prove the selected robot belongs to it.
    freshRs();
    ownerRobots = [32];
    mode = 'down';
    const previousTarget = savedTarget(await db.getRobotStreamerIntegrationBySlot(1, a3));
    let providerReads = [targetPageReads, rosterReads];
    const refusedReplacement = await call('PUT', base, 1, { ...target(32, 'opaque-initial'), enabled: false });
    assert.strictEqual(refusedReplacement.status, 400);
    assert.deepStrictEqual([targetPageReads, rosterReads], providerReads.map(count => count + 1));
    assert.deepStrictEqual(savedTarget(await db.getRobotStreamerIntegrationBySlot(1, a3)), previousTarget);
    mode = 'ready';
    providerReads = [targetPageReads, rosterReads];
    const replacement = await call('PUT', base, 1, { ...target(32, 'opaque-initial'), enabled: true });
    assert.deepStrictEqual([replacement.status, replacement.json?.integration?.robot_id], [200, '32']);
    assert.deepStrictEqual([targetPageReads, rosterReads], providerReads.map(count => count + 1));
    assert.strictEqual((await db.getRobotStreamerIntegrationBySlot(1, a3)).token, 'opaque-initial');

    // A nonempty malformed input is never equivalent to leaving the saved target alone.
    const malformedTargets = [
        { robot_input: 'not-a-robot' }, { robot_input: 'camera 32' },
        { robot_input: 'https://robotstreamer.example/robot/32x' }, { robot_input: '1000000000000' },
        { robot_id: 32.5 }, { robot_id: false }, { robot_input: [], robot_id: 32 },
        { robot_input: 'not-a-robot', robot_id: 32 }, { robot_input: '32', robot_id: 31 },
    ];
    mode = 'ready';
    ownerRobots = [31, 32];
    for (const targetFields of malformedTargets) {
        for (const token of ['', 'opaque-updated']) {
            const before = await db.getRobotStreamerIntegrationBySlot(1, a3);
            const reads = [targetPageReads, rosterReads];
            const res = await call('PUT', base, 1, {
                managed_stream_id: a3, enabled: false, mirror_chat: false, token, ...targetFields,
            });
            const label = JSON.stringify(targetFields) + (token ? ' with replacement credentials' : ' with saved credentials');
            assert.strictEqual(res.status, 400, label);
            assert.match(res.json.error, /RobotStreamer robot ID or stream URL/, label);
            assert.deepStrictEqual([targetPageReads, rosterReads], reads, label + ' does not ask the provider');
            const after = await db.getRobotStreamerIntegrationBySlot(1, a3);
            assert.deepStrictEqual([after.enabled, after.mirror_chat, ...savedTarget(after)],
                [before.enabled, before.mirror_chat, ...savedTarget(before)], label + ' leaves all saved settings unchanged');
        }
    }


    server.close();

    quiet('rs-slot-only: ok');
    process.exit(0);
})().catch((err) => {
    quiet(err);
    try { server && server.close(); } catch { /* */ }
    process.exit(1);
});
})().catch((err) => { quiet(err); process.exit(1); });
