/**
 * RobotStreamer target lists are cached per token+robot for 5 minutes
 * (plan-restream A2), hardened per review:
 * - only valid successes cache (a provider failure returned as HTTP 200 —
 *   with or without an empty robots array — is not cached; a genuine empty
 *   list is);
 * - login/validate/save/remove invalidate, concurrent cold reads coalesce to
 *   one call, and a pending read superseded mid-flight refetches instead of
 *   returning the old targets;
 * - keys are token hashes (never raw tokens), entries store only the
 *   extracted robot list, and all cache/invalidation state is bounded.
 * The served GET uses the cache.
 *
 *   node test/restream-rs-cache.test.js
 */
'use strict';
const assert = require('assert');
const http = require('http');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const express = require('express');

process.env.NODE_ENV = 'test';
process.env.LIVE_DRILL = '1'; // no RobotStreamer polling alongside inert fixture requests
const quiet = console.log;
console.log = () => {};
console.warn = () => {};

const db = require('../server/db/database');
const auth = require('../server/auth/auth');
const signIn = async (req) => {
    const id = Number(req.headers['x-test-user'] || 0);
    const u = id ? await db.getUserById(id) : null;
    if (u) { req.user = u; req.authSource = 'network'; }
    return u;
};
auth.requireAuth = async (req, res, next) => ((await signIn(req)) ? next() : res.status(401).json({ error: 'Authentication required' }));
auth.optionalAuth = async (req, res, next) => { await signIn(req); next(); };

const robotStreamerService = require('../server/integrations/robotstreamer-service');
let pageLoadCalls = 0;
let pageLoadImpl = async () => ({ robots: [{ robots: [{ robot_id: '1', robot_name: 'One', status: 'online', viewers: 3 }, { robot_id: '2', robot_name: 'Two', status: 'offline', viewers: 0 }] }] });
robotStreamerService.robotPageLoad = async (...args) => { pageLoadCalls++; return pageLoadImpl(...args); };

const results = [];
const check = (name, cond) => { results.push([name, !!cond]); quiet(`${cond ? '✓' : '✗'} ${name}`); };

const TTL = 5 * 60_000;

(async () => {
    // Unit: the cache seam itself.
    const t0 = Date.now();
    const a = await robotStreamerService.cachedRobots('tok-unit', '1', t0);
    const b = await robotStreamerService.cachedRobots('tok-unit', '1', t0 + TTL - 1);
    check('second read inside 5 min is cached', pageLoadCalls === 1 && b === a && a.length === 2);
    await robotStreamerService.cachedRobots('tok-unit', '1', t0 + TTL);
    check('read after 5 min refetches', pageLoadCalls === 2);
    await robotStreamerService.cachedRobots('tok-other', '1', t0 + TTL);
    check('a different token does not share the entry', pageLoadCalls === 3);
    check('cache keys carry no raw token', [...robotStreamerService._robotsCache.keys()].every((k) => !k.includes('tok-unit') && !k.includes('tok-other')));

    // Provider error as HTTP 200 (no robots array): not cached, recovery visible.
    pageLoadImpl = async () => ({ error: 'upstream hiccup' });
    let threw = false;
    try { await robotStreamerService.cachedRobots('tok-err', '1'); } catch { threw = true; }
    check('invalid provider response throws', threw);

    // Provider failure as HTTP 200 WITH an empty robots array: still a failure,
    // never cached as a genuine empty list.
    pageLoadImpl = async () => ({ ok: false, error: 'login required', robots: [] });
    const callsBeforeFailEmpty = pageLoadCalls;
    let threwFailEmpty = false;
    try { await robotStreamerService.cachedRobots('tok-fail-empty', '1'); } catch { threwFailEmpty = true; }
    check('failure-as-200 with robots:[] throws and is not cached', threwFailEmpty && pageLoadCalls === callsBeforeFailEmpty + 1
        && ![...robotStreamerService._robotsCache.keys()].some((k) => k === robotStreamerService.robotsCacheKey('tok-fail-empty', '1')));
    pageLoadImpl = async () => ({ robots: [{ robots: [{ robot_id: '9', robot_name: 'Nine', status: 'online', viewers: 1 }] }] });
    const recovered = await robotStreamerService.cachedRobots('tok-err', '1');
    check('recovery is visible immediately (error was not cached)', recovered.length === 1 && recovered[0].robot_id === '9');

    // A genuine empty list caches normally.
    pageLoadImpl = async () => ({ robots: [] });
    const empty1 = await robotStreamerService.cachedRobots('tok-empty', '1');
    const callsAfterEmpty = pageLoadCalls;
    const empty2 = await robotStreamerService.cachedRobots('tok-empty', '1');
    check('genuine empty list is cached', empty1.length === 0 && empty2 === empty1 && pageLoadCalls === callsAfterEmpty);

    // Concurrent cold reads coalesce to one outbound call.
    let release;
    pageLoadImpl = () => new Promise((resolve) => { release = () => resolve({ robots: [{ robots: [{ robot_id: '5', robot_name: 'Five', status: 'online', viewers: 0 }] }] }); });
    const callsBeforeCoalesce = pageLoadCalls;
    const p1 = robotStreamerService.cachedRobots('tok-conc', '1');
    const p2 = robotStreamerService.cachedRobots('tok-conc', '1');
    release();
    const [c1, c2] = await Promise.all([p1, p2]);
    check('concurrent cold reads coalesce', pageLoadCalls === callsBeforeCoalesce + 1 && c1 === c2 && c1[0].robot_id === '5');

    // Invalidate a pending flight. The cache cannot decide whether its slot still exists,
    // so it must return a superseded marker and leave the next selection to the mounted GET.
    let release2;
    let loads = 0;
    pageLoadImpl = async () => {
        if (++loads === 1) await new Promise((resolve) => { release2 = resolve; });
        return { robots: [{ robots: [{ robot_id: '1' }] }] };
    };
    const staleRead = robotStreamerService.cachedRobots('tok-stale', '1');
    robotStreamerService.invalidateRobotsCache('tok-stale');
    release2();
    check('superseded cache lookup neither returns targets nor refetches', await staleRead === null && loads === 1);

    pageLoadImpl = async () => ({ robots: [{ robots: [{ robot_id: '1', robot_name: 'One', status: 'online', viewers: 3 }] }] });

    // Explicit invalidation forces a refetch.
    const callsBeforeInvalidate = pageLoadCalls;
    robotStreamerService.invalidateRobotsCache('tok-unit');
    await robotStreamerService.cachedRobots('tok-unit', '1');
    check('invalidation forces refetch', pageLoadCalls === callsBeforeInvalidate + 1);

    // The cache is bounded.
    pageLoadImpl = async () => ({ robots: [] });
    for (let i = 0; i < 510; i++) await robotStreamerService.cachedRobots(`tok-bound-${i}`, '1');
    check('cache is bounded', robotStreamerService._robotsCache.size <= 500);

    // Invalidation state does not grow per token: one generation counter, no map.
    for (let i = 0; i < 600; i++) robotStreamerService.invalidateRobotsCache(`tok-gen-${i}`);
    check('invalidation state is bounded (no retained generations or completed flights)', robotStreamerService._robotsGens === undefined && robotStreamerService._robotsGen === undefined && robotStreamerService._robotsInflight.size === 0);

    // Served: two GETs for one slot make one outbound page load.
    pageLoadImpl = async () => ({ robots: [{ robots: [{ robot_id: '1', robot_name: 'One', status: 'online', viewers: 3 }, { robot_id: '2', robot_name: 'Two', status: 'offline', viewers: 0 }] }] });
    await db.initDb();
    const raw = db.getDb();
    const runId = Date.now();
    await raw.prepare(`INSERT INTO users (id, username, display_name, email, password_hash, role) OVERRIDING SYSTEM VALUE VALUES (41, 'cacheuser', 'cache', 'cache@x', 'x', 'streamer') ON CONFLICT (id) DO NOTHING`).run();
    await db.ensureChannel(41);
    const chan = await db.getChannelByUserId(41);
    const slotId = Number((await db.createManagedStream({ user_id: 41, channel_id: chan.id, slug: `cache-${runId}`, title: 'cache', stream_key: `key-cache-${runId}` })).lastInsertRowid);
    await db.upsertRobotStreamerIntegration(41, { token: 'tok-served', robot_id: '1', owner_id: '7', owner_name: 'owner' }, slotId);

    const app = express();
    app.use(express.json());
    app.use('/api/robotstreamer', require('../server/integrations/routes'));
    const server = app.listen(0, '127.0.0.1');
    await new Promise((r) => server.once('listening', r));
    const send = (method = 'GET', suffix = '', body = null, slot = slotId) => new Promise((resolve, reject) => {
        const text = body == null ? null : JSON.stringify(body);
        const headers = { 'x-test-user': '41' };
        if (text != null) {
            headers['content-type'] = 'application/json';
            headers['content-length'] = Buffer.byteLength(text);
        }
        const req = http.request({ hostname: '127.0.0.1', port: server.address().port,
            path: `/api/robotstreamer/integration${suffix}?managed_stream_id=${slot}`, method, agent: false, headers }, (res) => {
            let response = '';
            res.on('data', (c) => { response += c; });
            res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(response) }));
        });
        req.on('error', reject);
        req.setTimeout(5000, () => req.destroy(new Error('fixture request timed out')));
        req.end(text);
    });
    const get = () => send();
    const before = pageLoadCalls;
    const g1 = await get();
    const g2 = await get();
    check('two served GETs make one outbound page load', pageLoadCalls === before + 1);
    check('both GETs serve the robots', g1.body.integration.available_robots?.length === 2 && g2.body.integration.available_robots?.length === 2);

    // A settings-only save (no upstream validation) still invalidates the cache.
    const callsBeforeSave = pageLoadCalls;
    await robotStreamerService.upsertIntegration(41, { mirror_chat: false }, slotId);
    await robotStreamerService.cachedRobots('tok-served', '1');
    check('settings-only save invalidates cached targets', pageLoadCalls === callsBeforeSave + 1);
    // The committed request uses the current slot row, even when another slot shares its
    // account's cache. Serve all reads/writes via the real router and disposable store.
    const original = 'fixture-old-account', replacement = 'fixture-new-account';
    const payload = (label, robot = '11') => ({ status: 'ok', title_data: { robot_name: label, owner_name: label },
        robots: [{ robots: [{ robot_id: robot, robot_name: label, status: 'online', viewers: 2 }] }] });
    const sharedSlot = Number((await db.createManagedStream({ user_id: 41, channel_id: chan.id, slug: `cache-shared-${runId}`,
        title: 'cache shared', stream_key: `key-cache-shared-${runId}` })).lastInsertRowid);
    let requestedAccounts;
    let loginToken;
    const load = robotStreamerService.robotPageLoad;
    robotStreamerService.robotPageLoad = async (token, robot) => {
        requestedAccounts.push(token);
        return await load(token, robot);
    };
    robotStreamerService._rsApiPost = async (path) => {
        if (path === '/v1/login') return { status: 'ok', user_id: 7, user_name: loginToken, token: loginToken };
        if (path === '/v1/get_user_settings') return { robots: [{ robot_id: '11' }, { robot_id: '22' }] };
        throw new Error('unexpected provider operation');
    };
    const reset = async () => {
        for (const slot of [slotId, sharedSlot]) await db.upsertRobotStreamerIntegration(41, {
            token: original, robot_id: '11', owner_name: 'before', enabled: 0, mirror_chat: 1,
        }, slot);
        for (const token of [original, replacement]) robotStreamerService.invalidateRobotsCache(token);
        pageLoadImpl = async (token, robot) => payload(token, robot);
        requestedAccounts = [];
    };
    const targets = ({ body }) => body.integration.available_robots.map((robot) => robot.robot_name);
    const view = (response) => {
        const { exists, integration } = response.body;
        return [response.status, exists, integration.robot_id, integration.owner_name, integration.mirror_chat, targets(response)];
    };
    const pauseFirstLoad = () => {
        let started, release;
        const entered = new Promise((resolve) => { started = resolve; });
        const hold = new Promise((resolve) => { release = resolve; });
        pageLoadImpl = async (token, robot) => {
            if (requestedAccounts.length === 1) {
                started();
                return await hold;
            }
            return payload(token, robot);
        };
        return { entered, release: (body = payload('obsolete targets')) => release(body) };
    };
    for (const [name, malformed] of [
        ['explicit success=false', { success: false, robots: [] }],
        ['failure with targets', { status: 'failed', robots: payload('old').robots }],
        ['invalid nested array', { status: 'ok', robots: [{ robots: {} }] }],
        ['missing robot ID', { status: 'ok', robots: [{ robots: [{ robot_name: 'incomplete' }] }] }],
        ...[{}, [11], null, false, 0, '0', '000', '', '  ', -1, '-1', '+1', 1.5, '1.5', '1e2', 'null',
            'undefined', 'unknown', 9007199254740992, '9007199254740992'].map((id) => [
            'invalid robot ID ' + JSON.stringify(id), payload('ignored invalid ID', id),
        ]),
        ['mixed valid and malformed IDs', { robots: [{ robots: [{ robot_id: 11 }] }, { robots: [{ robot_id: '0' }] }] }],
    ]) {
        await reset();
        pageLoadImpl = async (token, robot) => requestedAccounts.length === 1 ? malformed : payload(token, robot);
        check(`mounted GET does not cache ${name}`, targets(await get()).length === 0
            && targets(await get())[0] === original && requestedAccounts.length === 2);
    }
    await reset();
    pageLoadImpl = async () => ({ status: 'ok', robots: [{ robots: [] }] });
    check('a well-formed empty owner inventory caches', targets(await get()).length === 0
        && targets(await get()).length === 0 && requestedAccounts.length === 1);

    for (const [name, mutate, expectedToken, expectedRobot] of [
        ['validate', () => send('POST', '/validate', { robot_input: '11' }), original, '11'],
        ['settings-only save', () => send('PUT', '', { mirror_chat: false }), original, '11'],
        ['robot change', () => send('PUT', '', { robot_input: '22' }), original, '22'],
        ['token replacement', () => send('PUT', '', { token: replacement, robot_input: '22' }), replacement, '22'],
        ['same-token login', () => { loginToken = original; return send('POST', '/login', { user_name: 'fixture', password: 'fixture-value' }); }, original, '11'],
        ['new-token login', () => { loginToken = replacement; return send('POST', '/login', { user_name: 'fixture', password: 'fixture-value' }); }, replacement, '11'],
        ['removal', () => send('DELETE'), null, ''],
    ]) {
        await reset();
        const gate = pauseFirstLoad();
        const delayed = get();
        await Promise.race([gate.entered, delayed.then(() => { throw new Error('GET did not wait for its provider'); })]);
        const mutation = await mutate();
        const beforeRelease = requestedAccounts.length;
        // A provider error on an obsolete lookup is superseded just like an obsolete success.
        gate.release(name === 'validate' ? { ok: false, robots: [] } : undefined);
        const returned = await delayed;
        const retried = requestedAccounts.slice(beforeRelease);
        const next = await get();
        const expected = expectedToken ? [expectedToken] : [];
        check(`delayed GET returns current row after ${name}`, mutation.status === 200
            && returned.status === 200 && next.status === 200 && returned.body.exists === Boolean(expectedToken)
            && returned.body.integration.robot_id === expectedRobot
            && JSON.stringify(view(returned)) === JSON.stringify(view(next))
            && JSON.stringify(targets(returned)) === JSON.stringify(expected)
            && JSON.stringify(retried) === JSON.stringify(expected)
            && !Object.hasOwn(returned.body.integration, 'token'));
    }

    for (const [name, replaceToken] of [
        ['save', () => send('PUT', '', { token: replacement, robot_input: '22' })],
        ['login', () => { loginToken = replacement; return send('POST', '/login', { user_name: 'fixture', password: 'fixture-value' }); }],
    ]) {
        await reset();
        await send('GET', '', null, sharedSlot);
        pageLoadImpl = async (token, robot) => payload(token === original ? 'updated former account' : token, robot);
        check(`${name} clears the former account for another slot sharing it`, (await replaceToken()).status === 200
            && targets(await send('GET', '', null, sharedSlot))[0] === 'updated former account');
    }

    // When the old flight finishes after another slot has warmed the current generation,
    // it must use that result (not make a third upstream request or overwrite it).
    await reset();
    const gate = pauseFirstLoad();
    const delayed = get();
    await Promise.race([gate.entered, delayed.then(() => { throw new Error('GET did not wait for its provider'); })]);
    const changed = await send('PUT', '', { mirror_chat: false });
    const current = await send('GET', '', null, sharedSlot);
    gate.release();
    check('both slots share a current generation after invalidation', changed.status === 200
        && targets(await delayed)[0] === original && targets(current)[0] === original && requestedAccounts.length === 2);
    // The same holds if the replacement flight is still in progress. An invalidation
    // for a different account must not delay or refetch this account's provider load.
    await reset();
    let firstRelease, secondRelease, firstEntered, secondEntered;
    const firstStarted = new Promise((resolve) => { firstEntered = resolve; });
    const secondStarted = new Promise((resolve) => { secondEntered = resolve; });
    pageLoadImpl = (token, robot) => {
        if (requestedAccounts.length === 1) return new Promise((resolve) => {
            firstRelease = () => resolve(payload('obsolete targets')); firstEntered();
        });
        if (requestedAccounts.length === 2) return new Promise((resolve) => {
            secondRelease = () => resolve(payload(token, robot)); secondEntered();
        });
        return Promise.resolve(payload('unexpected extra load'));
    };
    const cachedRobots = robotStreamerService.cachedRobots;
    let joinCurrent;
    const joined = new Promise((resolve) => { joinCurrent = resolve; });
    let reads = 0;
    robotStreamerService.cachedRobots = function (...args) {
        if (++reads === 3) joinCurrent(true);
        return cachedRobots.apply(this, args);
    };
    const pendingOld = get();
    await Promise.race([firstStarted, pendingOld.then(() => { throw new Error('first GET did not pause'); })]);
    const saved = await send('PUT', '', { mirror_chat: false });
    const pendingNew = send('GET', '', null, sharedSlot);
    await Promise.race([secondStarted, pendingNew.then(() => { throw new Error('second GET did not pause'); })]);
    robotStreamerService.invalidateRobotsCache(replacement);
    firstRelease();
    const didJoin = await Promise.race([joined, pendingOld.then(() => false)]);
    secondRelease();
    const [latestOld, latestNew] = await Promise.all([pendingOld, pendingNew]);
    robotStreamerService.cachedRobots = cachedRobots;
    check('delayed and overlapping GETs join one current flight; another account cannot supersede it',
        didJoin && saved.status === 200 && targets(latestOld)[0] === original && targets(latestNew)[0] === original
        && requestedAccounts.length === 2);

    await reset();
    pageLoadImpl = async () => ({ robots: [{ robots: [{ robot_id: 11 }, { robot_id: '11' }, { robot_id: ' 22 ' }] }] });
    check('numeric and decimal string IDs serve the same canonical target, with a distinct next target',
        JSON.stringify((await get()).body.integration.available_robots.map((robot) => robot.robot_id)) === '["11","22"]');

    // Hold a mutation immediately before its actual DB write, not before provider validation.
    // The second request commits meanwhile. Next load a fresh roster for the intermediate
    // account on another slot: the delayed write must invalidate the token it truly displaces.
    const addSlot = async (name) => Number((await db.createManagedStream({ user_id: 41, channel_id: chan.id,
        slug: name + '-' + runId, title: name, stream_key: name + '-' + runId })).lastInsertRowid);
    const replacementSlot = await addSlot('cache-replacement');
    const nextSlot = await addSlot('cache-next-token');
    const independentSlot = await addSlot('cache-independent');
    const nextToken = 'fixture-next-account';
    const independent = 'fixture-independent-account';
    const addBinding = (slot, token) => db.upsertRobotStreamerIntegration(41, {
        token, robot_id: '11', enabled: 0, mirror_chat: 1,
    }, slot);
    const readPeer = (slot) => send('GET', '', null, slot);
    const mutateSlot = (kind, token) => {
        if (kind === 'remove') return send('DELETE');
        if (kind === 'save') return send('PUT', '', { token, robot_input: '11' });
        loginToken = token;
        return send('POST', '/login', { user_name: 'fixture', password: 'fixture-value' });
    };
    for (const [delayedKind, fastKind, sameToken] of [
        ['login', 'save', false], ['save', 'login', false],
        ['remove', 'login', false], ['login', 'remove', false],
        ['remove', 'save', false], ['save', 'remove', false],
        ['login', 'save', true], ['save', 'login', true],
    ]) {
        await reset();
        await addBinding(replacementSlot, replacement);
        await addBinding(nextSlot, nextToken);
        await addBinding(independentSlot, independent);
        robotStreamerService.invalidateRobotsCache(nextToken);
        robotStreamerService.invalidateRobotsCache(independent);
        const peer = fastKind === 'remove' ? sharedSlot : replacementSlot;
        const secondToken = fastKind === 'remove' ? original : replacement;
        const finalToken = sameToken ? replacement : nextToken;
        const method = delayedKind === 'remove' ? 'deleteRobotStreamerIntegrationForSlot' : 'upsertRobotStreamerIntegration';
        const write = db[method];
        let entered, release;
        const queued = new Promise((resolve) => { entered = resolve; });
        const held = new Promise((resolve) => { release = resolve; });
        db[method] = async function (...args) {
            // Exactly one delayed write; the next real request uses the real DB helper.
            db[method] = write;
            entered();
            await held;
            return write(...args);
        };
        const delayed = mutateSlot(delayedKind, finalToken);
        await Promise.race([queued, delayed.then(() => { throw new Error('mutation did not enter its real write'); })]);
        const fast = await mutateSlot(fastKind, replacement);
        const initialLabel = (await readPeer(peer)).body.integration.available_robots[0]?.robot_name;
        await readPeer(nextSlot);
        await readPeer(independentSlot);
        let lateFlight, finishLate, lateStarted;
        if (delayedKind === 'remove' && fastKind === 'save') {
            // Expire the intermediate generation, hold its refresh, then remove the other slot.
            // The late reply must join/reuse the committed generation, not install stale targets.
            robotStreamerService.invalidateRobotsCache(secondToken);
            const enteredLate = new Promise((resolve) => { lateStarted = resolve; });
            pageLoadImpl = async (token, robot) => {
                if (token !== secondToken) return payload(token, robot);
                lateStarted();
                return new Promise((resolve) => { finishLate = () => resolve(payload('superseded', robot)); });
            };
            lateFlight = readPeer(peer);
            await Promise.race([enteredLate, lateFlight.then(() => { throw new Error('old intermediate GET did not wait'); })]);
        }
        release();
        const result = await delayed;
        pageLoadImpl = async (token, robot) => payload(token + '-refreshed', robot);
        const beforeReaders = requestedAccounts.length;
        finishLate?.();
        const [latest, unrelated, newPeer] = await Promise.all([readPeer(peer), readPeer(independentSlot), readPeer(nextSlot)]);
        const lateResult = lateFlight && await lateFlight;
        const actual = await db.getRobotStreamerIntegrationBySlot(41, slotId);
        const requested = requestedAccounts.slice(beforeReaders);
        const useNext = delayedKind !== 'remove' && !sameToken;
        check('committed token invalidation: ' + delayedKind + ' after ' + fastKind + (sameToken ? ' (same token)' : ''), fast.status === 200 && result.status === 200
            && initialLabel === secondToken
            && (actual?.token || null) === (delayedKind === 'remove' ? null : finalToken)
            && targets(latest)[0] === (fastKind === 'remove' ? secondToken : secondToken + '-refreshed')
            && targets(unrelated)[0] === independent && !requested.includes(independent)
            && targets(newPeer)[0] === (useNext ? nextToken + '-refreshed' : nextToken)
            && (!lateResult || targets(lateResult)[0] === secondToken + '-refreshed')
            && requested.filter((token) => token === secondToken).length === (fastKind === 'remove' ? 0 : 1));
    }

    await reset();
    await readPeer(sharedSlot);
    await assert.rejects(raw.tx(async () => {
        await robotStreamerService.writeIntegration(41, { token: replacement }, slotId);
        await robotStreamerService.removeIntegration(41, slotId);
        throw new Error('fixture rolls back');
    }), /fixture rolls back/);
    const beforeRollbackRead = requestedAccounts.length;
    const afterRollback = await readPeer(sharedSlot);
    check('rolled-back saves and removals cannot invalidate a committed shared roster',
        (await db.getRobotStreamerIntegrationBySlot(41, slotId))?.token === original
        && targets(afterRollback)[0] === original && requestedAccounts.length === beforeRollbackRead);

    // No integration row to lock yet. Both ordinary links still complete and each
    // write returns its own committed snapshot, without violating the slot uniqueness.
    const unconfigured = await addSlot('cache-unconfigured');
    const linked = await Promise.all([original, replacement].map((token) =>
        robotStreamerService.writeIntegration(41, { token, robot_id: '11' }, unconfigured).catch(() => null)));
    const oneBinding = await raw.prepare('SELECT token FROM robotstreamer_integrations WHERE managed_stream_id = ?').all(unconfigured);
    check('concurrent first links serialize on the slot, each returning its own row',
        linked[0]?.token === original && linked[1]?.token === replacement
        && oneBinding.length === 1 && [original, replacement].includes(oneBinding[0].token));

    // padded-id: a robot ID stored as 011 is robot 11 wherever it is matched or shown: the
    // served ID, the picker's selection, the viewer count and the login's robot count.
    {
        const paddedSlot = await addSlot('cache-padded');
        await db.upsertRobotStreamerIntegration(41, { token: 'fixture-padded-account', robot_id: '011', enabled: 0, mirror_chat: 1 }, paddedSlot);
        const paddedPage = { status: 'ok', title_data: { robot_name: 'Eleven', owner_name: 'owner' },
            robots: [{ robots: [{ robot_id: 11, robot_name: 'Eleven', status: 'online', viewers: 4 },
                { robot_id: '22', robot_name: 'Twenty-two', status: 'offline', viewers: 1 }] }] };
        pageLoadImpl = async () => paddedPage;
        const served = (await send('GET', '', null, paddedSlot)).body.integration;
        const ids = served.available_robots.map((robot) => robot.robot_id);
        check('padded-id: a stored 011 is served as robot 11, one of the picker targets',
            served.robot_id === '11' && JSON.stringify(ids) === '["11","22"]');

        // The workspace picker selects it, both from the served row and from a raw 011.
        const source = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'broadcast-workspace.js'), 'utf8');
        const fn = (name) => {
            const start = source.indexOf(`function ${name}(`);
            return start < 0 ? '' : source.slice(start, source.indexOf('\n}\n', start) + 3);
        };
        const select = { options: [], selected: '',
            set innerHTML(_) { this.options = []; },
            appendChild(option) { this.options.push(option); },
            get value() { return this.selected; },
            set value(v) { this.selected = this.options.some((o) => o.value === v) ? v : ''; } };
        const sandbox = { document: { getElementById: (id) => (id === 'ws-rs-rs-robot-select' ? select : null),
            createElement: () => ({ value: '', textContent: '' }) } };
        vm.runInNewContext(fn('_wsCanonicalRsRobotId') + fn('_wsPopulateSlotRsRobotSelect')
            + '\nthis.populate = _wsPopulateSlotRsRobotSelect;', sandbox);
        sandbox.populate(served.available_robots, served.robot_id);
        const fromServed = select.value;
        sandbox.populate(served.available_robots, '011');
        check('padded-id: the picker selects robot 11 for a stored 011', fromServed === '11' && select.value === '11');

        // Validating the stored 011 counts robot 11's viewers; so does the viewer poll.
        robotStreamerService._rsViewerCounts.clear();
        const validated = await send('POST', '/validate', {}, paddedSlot);
        check('padded-id: validating a stored 011 counts robot 11 and its viewers',
            validated.status === 200 && validated.body.integration.robot_id === '11'
            && robotStreamerService.getRsViewerCount(41, paddedSlot) === 4
            && robotStreamerService._extractRobotViewers(paddedPage, '011') === 4);

        // A login whose account lists 011 and 11 has one robot, so it is selected for the user.
        const apiPost = robotStreamerService._rsApiPost;
        robotStreamerService._rsApiPost = async (route) => {
            if (route === '/v1/login') return { status: 'ok', user_id: 7, user_name: 'padded', token: 'fixture-padded-account' };
            if (route === '/v1/get_user_settings') return { robots: [{ robot_id: '011' }, { robot_id: 11 }] };
            throw new Error('unexpected provider operation');
        };
        const login = await send('POST', '/login', { user_name: 'fixture', password: 'fixture-value' }, paddedSlot);
        robotStreamerService._rsApiPost = apiPost;
        check('padded-id: a login listing 011 and 11 counts one robot and selects it',
            login.status === 200 && login.body.robot_count === 1
            && JSON.stringify(login.body.available_robots.map((robot) => robot.robot_id)) === '["11"]'
            && login.body.integration.robot_id === '11');
    }

    await new Promise((resolve) => server.close(resolve));

    const failed = results.filter(([, ok]) => !ok);
    quiet(failed.length ? `\n${failed.length} failed` : '\nall passed');
    process.exit(failed.length ? 1 : 0);
})().catch((e) => { quiet('ERR', e); process.exit(1); });
