/**
 * One RobotStreamer login, many slots (plan-restream-accounts A2 part 3, on top of #1848).
 *
 *  - GET /api/robotstreamer/accounts?managed_stream_id=B lists the RobotStreamer accounts this
 *    person signed in with on their other slots: one entry per account, never a token, not the
 *    account B already uses, not an account-level row, not a row without a name to show.
 *  - POST /api/robotstreamer/integration/reuse copies that sign-in to B on the server: A and B then
 *    share one login, A is untouched, nothing is asked of RobotStreamer, and B's robot list loads.
 *  - Refused: another person's slot (either side), a slot that is gone or no longer signed in, and
 *    a slot that signed in to another account since the list was read. Refusals change nothing.
 *  - Twice and at once: one row, the same login; a lookup that failed is a 500, never "no accounts".
 *  - The Studio sheet (broadcast-workspace.js): one button per account, a tap sends no password and
 *    no token, holds Login and the other buttons until it answers, and a late answer for a slot
 *    the person left changes nothing on the page.
 *  - A Login by hand, or a tap, reloads the list: the buttons it showed go at once (they were
 *    counted against the old login), an answer still on its way never paints, a read that fails
 *    leaves no buttons, and an answer for a slot the person left never paints either.
 *
 *   ov test test/restream-rs-reuse.test.js
 */
'use strict';
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
process.env.NODE_ENV = 'test';
console.log = () => {};
console.warn = () => {};

const db = require('../server/db/database');
const auth = require('../server/auth/auth');
auth.requireAuth = async (req, res, next) => {
    const id = Number(req.headers['x-test-user'] || 0);
    const u = id ? await db.getUserById(id) : null;
    if (!u) return res.status(401).json({ error: 'Authentication required' });
    req.user = u;
    return next();
};
const svc = require('../server/integrations/robotstreamer-service');

// RobotStreamer doubles: every outbound call is counted.
let outbound = 0;
svc.robotPageLoad = async (token, robotId) => {
    outbound += 1;
    return { status: 'ok', title_data: { owner_id: '9', owner_name: 'alex', robot_name: `Robot ${robotId}` }, robots: [] };
};
svc._rsApiPost = async (route) => {
    outbound += 1;
    if (route === '/v1/get_user_settings') return { status: 'ok', robots: [{ robot_id: 42, robot_name: 'Botty' }] };
    throw new Error('unexpected RobotStreamer route ' + route);
};

let failures = 0;
const check = (name, fn) => { try { fn(); console.error('ok - ' + name); } catch (e) { failures += 1; console.error('FAIL - ' + name + ': ' + e.message); } };

async function serverChecks() {
    await db.initDb();
    const raw = db.getDb();
    const express = require('express');
    const app = express();
    app.use(express.json());
    app.use('/api/robotstreamer', require('../server/integrations/routes'));
    const server = app.listen(0);
    const base = `http://127.0.0.1:${server.address().port}/api/robotstreamer`;
    let nextUser = 1;
    const person = async () => {
        const id = nextUser++;
        await raw.prepare(`INSERT INTO users (id, username, display_name, email, password_hash, role) OVERRIDING SYSTEM VALUE VALUES (${id}, 'u${id}', 'u${id}', 'u${id}@x', 'x', 'streamer')`).run();
        await db.ensureChannel(id);
        const ch = await db.getChannelByUserId(id);
        const slot = async (slug, row) => {
            const sid = Number((await db.createManagedStream({ user_id: id, channel_id: ch.id, slug, title: `Slot ${slug}`, stream_key: `k${id}-${slug}` })).lastInsertRowid);
            if (row) await db.upsertRobotStreamerIntegration(id, row, sid);
            return sid;
        };
        const as = async (method, route, body) => {
            const r = await fetch(base + route, { method, headers: { 'x-test-user': String(id), 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
            return { status: r.status, body: await r.json().catch(() => ({})) };
        };
        const accounts = (sid) => as('GET', `/accounts?managed_stream_id=${sid}`);
        const reuse = (sid, from, account) => as('POST', '/integration/reuse', { managed_stream_id: sid, from_managed_stream_id: from, account });
        const row = (sid) => db.getRobotStreamerIntegrationBySlot(id, sid);
        return { id, slot, as, accounts, reuse, row };
    };
    const alex = { token: 'tok-alex', owner_id: '9', owner_name: 'alex', robot_id: '42', stream_name: 'Botty', enabled: 1 };

    {
        const p = await person();
        const a = await p.slot('a', alex);
        const b = await p.slot('b');
        const c = await p.slot('c', { token: 'tok-bob', owner_id: '7', owner_name: 'Bob', robot_id: '5' });
        await p.slot('d', { ...alex, token: 'tok-alex-2', robot_id: '43' });           // alex again, signed in on its own
        await p.slot('e', { token: 'tok-old', owner_name: 'Carol', robot_id: '8' });    // born before owner_id was kept
        await p.slot('f', { token: 'tok-nameless', robot_id: '3' });                    // no name to show
        await raw.prepare(`INSERT INTO robotstreamer_integrations (user_id, managed_stream_id, token, owner_id, owner_name) VALUES (${p.id}, NULL, 'tok-legacy', '11', 'legacy')`).run();
        const listed = await p.accounts(b);
        check('the sheet lists the accounts used on any other slot: one each, no token, legacy and nameless rows left out', () => {
            assert.equal(listed.status, 200, JSON.stringify(listed.body));
            const names = listed.body.accounts.map(x => x.owner_name).sort();
            assert.deepEqual(names, ['Bob', 'Carol', 'alex']);
            assert.ok(!JSON.stringify(listed.body).includes('tok-'), 'no token is served');
            const carol = listed.body.accounts.find(x => x.owner_name === 'Carol');
            assert.equal(carol.account, 'name:carol');
            assert.equal(listed.body.accounts.find(x => x.owner_name === 'Bob').from_slot_title, 'Slot c');
        });
        const onA = await p.accounts(a);
        check("a slot's own account is not offered to it again", () => {
            assert.deepEqual(onA.body.accounts.map(x => x.owner_name).sort(), ['Bob', 'Carol']);
        });

        const before = outbound;
        const alexEntry = listed.body.accounts.find(x => x.owner_name === 'alex');
        const used = await p.reuse(b, alexEntry.from_managed_stream_id, alexEntry.account);
        const rowA = await p.row(a);
        const rowB = await p.row(alexEntry.from_managed_stream_id);
        const copied = await p.row(b);
        check('two slots share one login: one tap copies the sign-in on the server and asks RobotStreamer nothing', () => {
            assert.equal(used.status, 200, JSON.stringify(used.body));
            assert.equal(used.body.changed, true);
            assert.equal(used.body.user_name, 'alex');
            assert.equal(used.body.integration.has_token, true);
            assert.equal(used.body.integration.robot_list_available, null, 'the sheet loads the robot list next');
            assert.ok(!JSON.stringify(used.body).includes('tok-'), 'no token is served');
            assert.equal(copied.token, rowB.token);
            assert.equal(copied.owner_id, '9');
            assert.equal(copied.owner_name, 'alex');
            assert.equal(copied.robot_id, '', 'the robot is chosen on this slot');
            assert.equal(copied.enabled, 0, 'nothing starts restreaming by itself');
            assert.equal(rowA.token, 'tok-alex');
            assert.equal(rowA.robot_id, '42', 'the other slot is untouched');
            assert.equal(outbound, before);
        });
        const roster = await p.as('GET', `/integration?managed_stream_id=${b}`);
        check("the copied login reads this slot's robot list", () => {
            assert.equal(roster.body.integration.robot_list_available, true);
            assert.deepEqual(roster.body.integration.available_robots.map(r => String(r.robot_id)), ['42']);
        });
        const again = await p.reuse(b, alexEntry.from_managed_stream_id, alexEntry.account);
        check('the same tap twice changes nothing the second time', () => {
            assert.equal(again.status, 200);
            assert.equal(again.body.changed, false);
        });

        const b2 = await p.slot('b2');
        const both = await Promise.all([p.reuse(b2, a, 'id:9'), p.reuse(b2, c, 'id:7')]);
        const kept = await p.row(b2);
        const rows = (await raw.prepare(`SELECT count(*)::int AS n FROM robotstreamer_integrations WHERE managed_stream_id = ${b2}`).get()).n;
        check('two taps at once leave one row with one whole login', () => {
            assert.ok(both.every(r => [200, 409].includes(r.status)), both.map(r => r.status).join());
            assert.equal(rows, 1);
            assert.ok((kept.token === 'tok-alex' && kept.owner_name === 'alex') || (kept.token === 'tok-bob' && kept.owner_name === 'Bob'));
        });

        const b3 = await p.slot('b3');
        // Slot a signed in to Bob after the sheet listed it as alex.
        await db.upsertRobotStreamerIntegration(p.id, { token: 'tok-bob', owner_id: '7', owner_name: 'Bob', robot_id: '5' }, a);
        const moved = await p.reuse(b3, a, 'id:9');
        await raw.prepare(`DELETE FROM managed_streams WHERE id = ${c}`).run();
        const gone = await p.reuse(b3, c, 'id:7');
        const empty = await p.slot('empty');
        const nothing = await p.reuse(b3, empty, 'id:9');
        const self = await p.reuse(b3, b3, 'id:9');
        const blank = await p.reuse(b3, a, '');
        const b3Row = await p.row(b3);
        check('a changed, deleted, empty or same slot is refused and nothing is written', () => {
            assert.equal(moved.status, 409, JSON.stringify(moved.body));
            assert.equal(gone.status, 403);
            assert.equal(nothing.status, 404);
            assert.equal(self.status, 400);
            assert.equal(blank.status, 400);
            assert.equal(b3Row, null);
        });

        const stranger = await person();
        const theirs = await stranger.slot('x');
        const steal = await stranger.reuse(theirs, b, 'id:9');
        const push = await p.reuse(theirs, b, 'id:9');
        const peek = await stranger.accounts(b);
        const strangerRow = await stranger.row(theirs);
        check("another person's slot is refused on either side, and their list is not readable", () => {
            assert.equal(steal.status, 403);
            assert.equal(push.status, 403);
            assert.equal(peek.status, 403);
            assert.equal(strangerRow, null);
        });

        const real = db.listRobotStreamerSignInsByUserId;
        db.listRobotStreamerSignInsByUserId = async () => { throw new Error('db down'); };
        const failed = await p.accounts(b);
        db.listRobotStreamerSignInsByUserId = real;
        check('a lookup that failed is an error, not "no accounts"', () => {
            assert.equal(failed.status, 500);
            assert.equal(failed.body.accounts, undefined);
        });
    }
    server.close();
}

// ── The Studio sheet's own handlers, with stand-in elements and answers ──
async function sheetChecks() {
    const ws = fs.readFileSync(path.join(__dirname, '../public/js/broadcast-workspace.js'), 'utf8');
    const bc = fs.readFileSync(path.join(__dirname, '../public/js/broadcast.js'), 'utf8');
    const cut = (text, a, b) => {
        const first = text.indexOf(a), last = text.indexOf(b, first + 1);
        assert.ok(first >= 0 && last > first, a);
        return text.slice(first, last);
    };
    const source = cut(bc, 'const _rsSlotIntegrationCache', 'function rsSlotIntegrationUsable')
        + cut(ws, 'let _wsSlotRsIntegration =', 'async function _wsLoadRestreamDests')
        + cut(ws, 'function _wsApplySlotRsToLiveStreams', 'function _wsCanRelinkRestreamDest')
        + cut(ws, 'function _wsShowSlotRsRosterStatus', 'function _wsRestreamPlatformChanged');
    const node = (extra = {}) => ({
        children: [], dataset: {}, style: {}, textContent: '', isConnected: true, disabled: false, listeners: {},
        append(...items) { this.children.push(...items); }, replaceChildren() { this.children = []; },
        addEventListener(type, fn) { this.listeners[type] = fn; }, focus() {}, contains: () => false, ...extra,
    });
    const fields = new Map();
    for (const id of ['ws-rs-rs-token', 'ws-rs-rs-robot-input', 'ws-rs-rs-status', 'ws-rs-rs-roster-status', 'ws-rs-rs-login', 'ws-rs-rs-account-list']) fields.set(id, node({ value: 'x' }));
    fields.set('ws-rs-platform', node({ value: 'robotstreamer' }));
    fields.set('ws-rs-rs-accounts', node({ hidden: true }));
    fields.set('ws-rs-rs-sign-in', node({ open: true }));
    fields.set('ws-rs-rs-username', node({ value: 'B', closest: () => ({ open: true }) }));
    fields.set('ws-rs-rs-password', node({ value: 'secret' }));
    const robotFieldset = { hidden: true };
    fields.set('ws-rs-rs-robot-list', node({ closest: () => robotFieldset }));
    const calls = [];
    let answer = null;
    const context = vm.createContext({
        _wsState: { selectedId: 41 }, _wsRenderRestreamList() {}, broadcastState: { streams: new Map() },
        api: (route, opts) => { calls.push({ route, body: opts?.body }); return answer(); },
        document: { activeElement: null, getElementById: (id) => fields.get(id), createElement: () => node() },
    });
    vm.runInContext(source, context);
    const run = (code) => vm.runInContext(code, context);
    context.picked = [];
    context.accounts = [
        { account: 'id:9', owner_name: 'alex', from_managed_stream_id: 40, from_slot_title: 'Main' },
        { account: 'name:carol', owner_name: 'Carol', from_managed_stream_id: 39, from_slot_title: '' },
    ];
    run('_wsRenderSlotRsAccounts(accounts, (button, account) => picked.push(account.account))');
    const list = fields.get('ws-rs-rs-account-list');
    check('the sheet shows one 44 px button per account, with the slot it came from', () => {
        assert.equal(fields.get('ws-rs-rs-accounts').hidden, false);
        assert.equal(list.children.length, 2);
        assert.equal(list.children[0].type, 'button');
        assert.match(list.children[0].className, /bc-restream-robot-card/);
        assert.equal(list.children[0].children[0].textContent, 'Use alex');
        assert.equal(list.children[0].children[1].textContent, 'from Main');
        assert.equal(list.children[1].children[1].textContent, 'from another slot');
        list.children[1].listeners.click();
        assert.deepEqual(context.picked, ['name:carol']);
    });
    run('_wsRenderSlotRsAccounts([], () => {})');
    check('no other accounts: the list stays hidden', () => assert.equal(fields.get('ws-rs-rs-accounts').hidden, true));

    run('_wsRenderSlotRsAccounts(accounts, () => {})');
    let release;
    answer = () => new Promise(r => { release = r; });
    const button = list.children[0];
    const pending = run('_wsRsUseAccount(button = document.getElementById("ws-rs-rs-account-list").children[0], 41, accounts[0])');
    check('a tap sends the slot, the other slot and the account: no password, no token, and holds every sign-in control', () => {
        assert.deepEqual(calls.at(-1), { route: '/robotstreamer/integration/reuse', body: { managed_stream_id: 41, from_managed_stream_id: 40, account: 'id:9' } });
        assert.equal(fields.get('ws-rs-rs-login').disabled, true);
        assert.ok(list.children.every(b => b.disabled));
    });
    release({ success: true, changed: true, binding_changed: false, user_name: 'alex',
        integration: { has_token: true, owner_name: 'alex', robot_id: '', managed_stream_id: 41, robot_list_available: null, available_robots: [] } });
    const ok = await pending;
    check('the answer signs this slot in, closes the sign-in form and asks for the robot list next', () => {
        assert.equal(ok, true);
        assert.equal(button.disabled, false);
        assert.equal(fields.get('ws-rs-rs-login').disabled, false);
        assert.equal(run('_wsSlotRsIntegration.owner_name'), 'alex');
        assert.equal(run('_wsSlotRsIntegration.robot_list_available'), null);
        assert.equal(fields.get('ws-rs-rs-sign-in').open, false);
        assert.equal(fields.get('ws-rs-rs-token').value, '');
        assert.match(fields.get('ws-rs-rs-status').textContent, /Signed in as alex, the same login as Main/);
    });

    fields.get('ws-rs-rs-sign-in').open = true;
    answer = () => new Promise(r => { release = r; });
    const late = run('_wsRsUseAccount(document.getElementById("ws-rs-rs-account-list").children[1], 41, accounts[1])');
    context._wsState.selectedId = 42;   // the person moved to another slot while it waited
    release({ success: true, changed: true, user_name: 'Carol', integration: { has_token: true, owner_name: 'Carol', robot_id: '' } });
    const lateResult = await late;
    check('a late answer for a slot the person left changes nothing on the page', () => {
        assert.equal(lateResult, false);
        assert.equal(run('_wsSlotRsIntegration.owner_name'), 'alex');
        assert.equal(fields.get('ws-rs-rs-sign-in').open, true);
    });
    context._wsState.selectedId = 41;

    answer = async () => { throw new Error('That slot now uses another RobotStreamer account. Reload and try again.'); };
    const refused = await run('_wsRsUseAccount(document.getElementById("ws-rs-rs-account-list").children[1], 41, accounts[1])');
    check('a refusal shows its one message and keeps the login this slot has', () => {
        assert.equal(refused, false);
        assert.equal(fields.get('ws-rs-rs-status').dataset.tone, 'error');
        assert.match(fields.get('ws-rs-rs-status').textContent, /another RobotStreamer account/);
        assert.equal(run('_wsSlotRsIntegration.owner_name'), 'alex');
        assert.equal(fields.get('ws-rs-rs-login').disabled, false);
    });

    // login-during-list: slot 41 shows A, other slots hold A and B, so the sheet first asks for [B].
    const lists = [];
    answer = () => new Promise(r => lists.push(r));
    run('rsAccounts = _wsSlotRsAccountsLoader(41, { canLoad: () => true, isOpen: () => true, onUse: () => {} })');
    run('_wsRenderSlotRsAccounts([], () => {})');
    run('rsAccounts.load()');
    const shown = () => list.children.map(b => b.children[0].textContent);
    const signIn = async (owner, changed = true) => {
        fields.get('ws-rs-rs-password').value = 'secret';
        answer = async () => ({ success: true, changed, user_name: owner,
            integration: { has_token: true, owner_name: owner, robot_id: '', managed_stream_id: 41, available_robots: [] } });
        const signedIn = await run('_wsRsLogin(document.getElementById("ws-rs-rs-login"), 41)');
        answer = () => new Promise(r => lists.push(r));
        if (signedIn) run('rsAccounts.reload()');
        return signedIn;
    };
    const byHand = await signIn('B');
    lists[0]({ accounts: [{ account: 'name:b', owner_name: 'B', from_managed_stream_id: 40, from_slot_title: 'Main' }] });
    await new Promise(r => setImmediate(r));
    check('login-during-list: an older list answering after a Login by hand never paints, the new one does', () => {
        assert.equal(byHand, true);
        assert.equal(run('_wsSlotRsIntegration.owner_name'), 'B');
        assert.equal(lists.length, 2, 'a Login asks for the list again');
        assert.deepEqual(calls.at(-1), { route: '/robotstreamer/accounts?managed_stream_id=41', body: undefined });
        assert.deepEqual(shown(), [], 'the list read against A (offering B) is dropped');
    });
    lists[1]({ accounts: [{ account: 'name:a', owner_name: 'A', from_managed_stream_id: 39, from_slot_title: 'Side' }] });
    await new Promise(r => setImmediate(r));
    check('login-during-list: the reloaded list offers A, the login this slot left', () => assert.deepEqual(shown(), ['Use A']));

    await signIn('B', false);
    lists[2]({ accounts: [{ account: 'name:a', owner_name: 'A', from_managed_stream_id: 39, from_slot_title: 'Side' }] });
    await new Promise(r => setImmediate(r));
    check('login-during-list: the same login again reloads and still offers A', () => {
        assert.equal(lists.length, 3);
        assert.deepEqual(shown(), ['Use A']);
    });

    answer = async () => { throw new Error('RobotStreamer login failed'); };
    fields.get('ws-rs-rs-password').value = 'secret';
    const failedLogin = await run('_wsRsLogin(document.getElementById("ws-rs-rs-login"), 41)');
    check('login-during-list: a failed Login asks for nothing and keeps the list', () => {
        assert.ok(!failedLogin);
        assert.equal(lists.length, 3);
        assert.deepEqual(shown(), ['Use A']);
    });

    await signIn('A');
    context._wsState.selectedId = 42;   // the person moved to another slot before the list answered
    lists[3]({ accounts: [{ account: 'name:b', owner_name: 'B', from_managed_stream_id: 40, from_slot_title: 'Main' }] });
    await new Promise(r => setImmediate(r));
    check('login-during-list: a list for a slot the person left never paints', () => assert.deepEqual(shown(), []));
    context._wsState.selectedId = 41;

    // painted-list-refresh: the sheet already shows [Use A] (read while this slot used B), then
    // this slot signs in as A. The painted buttons were counted against B: they go at once, and
    // only the refreshed answer may draw buttons again.
    const paint = async (accounts) => {
        run('rsAccounts = _wsSlotRsAccountsLoader(41, { canLoad: () => true, isOpen: () => true, onUse: () => {} })');
        answer = () => new Promise(r => lists.push(r));
        run('rsAccounts.load()');
        lists.at(-1)(accounts);
        await new Promise(r => setImmediate(r));
    };
    const accountA = { account: 'name:a', owner_name: 'A', from_managed_stream_id: 39, from_slot_title: 'Side' };
    const accountB = { account: 'name:b', owner_name: 'B', from_managed_stream_id: 40, from_slot_title: 'Main' };
    await paint({ accounts: [accountA] });
    check('painted-list-refresh: the list starts with Use A drawn', () => assert.deepEqual(shown(), ['Use A']));
    let asked = lists.length;
    await signIn('A');
    check('painted-list-refresh: a sign-in takes the painted buttons down before the new list answers', () => {
        assert.equal(lists.length, asked + 1, 'the list is asked for again');
        assert.deepEqual(shown(), []);
        assert.equal(fields.get('ws-rs-rs-accounts').hidden, true);
    });
    lists.at(-1)({ accounts: [accountB] });
    await new Promise(r => setImmediate(r));
    check('painted-list-refresh: the refreshed answer [B] draws only B', () => assert.deepEqual(shown(), ['Use B']));

    await paint({ accounts: [accountA] });
    asked = lists.length;
    answer = async () => { throw new Error('RobotStreamer login failed'); };
    fields.get('ws-rs-rs-password').value = 'secret';
    const failedAgain = await run('_wsRsLogin(document.getElementById("ws-rs-rs-login"), 41)');
    check('painted-list-refresh: a failed sign-in keeps Use A and asks for nothing', () => {
        assert.ok(!failedAgain);
        assert.equal(lists.length, asked);
        assert.deepEqual(shown(), ['Use A']);
    });

    let readFails;
    const rejecting = () => new Promise((resolve, reject) => { readFails = reject; });
    fields.get('ws-rs-rs-password').value = 'secret';
    answer = async () => ({ success: true, changed: true, user_name: 'A',
        integration: { has_token: true, owner_name: 'A', robot_id: '', managed_stream_id: 41, available_robots: [] } });
    assert.equal(await run('_wsRsLogin(document.getElementById("ws-rs-rs-login"), 41)'), true);
    answer = rejecting;
    run('rsAccounts.reload()');
    readFails(new Error('list read failed'));
    await new Promise(r => setImmediate(r));
    check('painted-list-refresh: a refreshed list that fails to load leaves no stale button, Login stays usable', () => {
        assert.deepEqual(shown(), []);
        assert.equal(fields.get('ws-rs-rs-accounts').hidden, true);
        assert.equal(fields.get('ws-rs-rs-login').disabled, false);
    });

    const markup = cut(ws, 'id="ws-rs-robotstreamer-fields"', 'id="ws-rs-rs-sign-in"');
    const loginWiring = cut(ws, "login.addEventListener('click'", 'const rsAccounts =');
    check('the sheet reloads the list after a Login by hand that signed this slot in', () => {
        assert.match(loginWiring, /const signedIn = await pending;/);
        assert.match(loginWiring, /if \(signedIn\) rsAccounts\.reload\(\);/);
    });
    const wiring = cut(ws, 'const rsAccounts =', "overlay.addEventListener('input'");
    check('the sheet holds the list above Sign in and loads it when RobotStreamer is shown', () => {
        assert.match(markup, /id="ws-rs-rs-accounts" hidden/);
        assert.match(markup, /id="ws-rs-rs-account-list"/);
        assert.match(wiring, /_wsSlotRsAccountsLoader\(slot, \{/);
        assert.match(wiring, /canLoad: \(\) => platformField\.value === 'robotstreamer'/);
        assert.match(wiring, /login\.disabled/, 'a tap waits for a Login that is running');
        assert.match(wiring, /if \(used\) \{ rsAccounts\.reload\(\);/, 'reloaded after a tap');
        assert.ok((ws.match(/loadRsAccounts\(\);/g) || []).length >= 2, 'loaded on open and on switching to RobotStreamer');
    });
}

(async () => {
    await serverChecks();
    await sheetChecks();
    if (failures) { console.error(failures + ' check(s) failed'); process.exit(1); }
    console.error('restream-rs-reuse: all checks passed');
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
