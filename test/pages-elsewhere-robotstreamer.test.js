/**
 * Your page on other sites, RobotStreamer first (server/profiles-elsewhere, docs/restreaming.md#your-page-there).
 *
 * Against a stub of RobotStreamer that behaves as measured on 2026-12-28 (never the real site): /v2/set_user_settings
 * takes the whole account, a robot left out is deleted, and a refused field still answers status true with
 * error[] { field: 'robot_desc<id>', error: 'robot:<id> …' } and keeps the old value.
 *
 *  - The description check knows the lab's rules and says what is wrong in plain words, with where.
 *  - syncRobotName does what it did: changes only its robot's name, keeps every other robot and field (panels with
 *    sound and alt_keycodes); it now writes nothing when the name is already the title, and reads another robot's
 *    or another field's error as not its own.
 *  - No robot is ever lost; two saves at once on one account both land; a refused description is the site's words
 *    and leaves the old one; another person's slot is 403 with no call; one save a minute; Take back; the token is
 *    in no log and no answer; a double quote is never sent; the routes are 404 with the switch off.
 *
 *  - The button rows (panels): label, command, price and colours are written; every field we do not know (keycode,
 *    alt_keycodes, sound) is kept from the button each one came from, never taken from what was sent; their problems
 *    say the row and button; Take back puts the rows back whole.
 *  - The kept versions are in page_elsewhere_versions (migration 0098): five at most, a restart keeps them, and they
 *    go with the account (export and erase in server/auth/account-data.js).
 *  - POST …/check answers the problems with no call to RobotStreamer.
 *
 * Fails on main (no server/profiles-elsewhere; syncRobotName writes an unchanged title and takes any robot's error).
 *   ov test test/pages-elsewhere-robotstreamer.test.js
 */
'use strict';
const assert = require('assert');
const http = require('http');

process.env.NODE_ENV = 'test';
const quiet = console.log;
const logged = [];
for (const k of ['log', 'warn', 'error', 'info']) console[k] = (...a) => { logged.push(a.map(String).join(' ')); };

const TOKEN = 'rs-token-SECRET-1228';
const OTHER_TOKEN = 'rs-token-OTHER-77';

const db = require('../server/db/database');
(async () => {
await db.initDb();
const raw = db.getDb();
const auth = require('../server/auth/auth');
auth.requireAuth = (req, res, next) => {
    const id = Number(req.headers['x-test-user'] || 0);
    db.getUserById(id).then((u) => { if (!u) return res.status(401).json({ error: 'Authentication required' }); req.user = u; next(); }, next);
};
const svc = require('../server/integrations/robotstreamer-service');
const pages = require('../server/profiles-elsewhere');
const rsSite = require('../server/profiles-elsewhere/robotstreamer');

// ── The stub ────────────────────────────────────────────────────────────────────────
const panels = [{ button_panels: [{ label: 'Drive', buttons: [
    { label: 'Fwd', command: 'f', price: 0, keycode: 87, style: { bg: '222222', text: 'ffffff' }, alt_keycodes: [38], sound: 'snd_9' }] }] }];
const accounts = {
    alex: { token: TOKEN, settings: { email: 'a@x', stream_key: '', chat_filter_type: 'all', chat_limit: '500' }, robots: new Map([
        ['42', { robot_id: '42', robot_name: 'Old name', robot_desc: 'Hello', tts_price: '5', pip_camera_id: '', control_filter: 'all', control_enabled: 'true', panels }],
        ['43', { robot_id: '43', robot_name: 'Second', robot_desc: 'Second page', tts_price: '0', control_filter: 'all', control_enabled: 'true', panels: [] }],
        ['44', { robot_id: '44', robot_name: 'Third', robot_desc: '', panels: JSON.stringify(panels) }],
    ]) },
    sam: { token: OTHER_TOKEN, settings: {}, robots: new Map([['90', { robot_id: '90', robot_name: 'Sam bot', robot_desc: 'Mine' }]]) },
};
const calls = { get: 0, set: 0 };
const sentBodies = [];
const wait = (ms) => new Promise(r => setTimeout(r, ms));
const RS_OK = /^[A-Za-z0-9 .,<>=?&:/\-_#!$]*$/;
let refuseWord = null;   // a rule of RobotStreamer's we do not know: refused there, passed here
let dropKeys = false;    // a page there that keeps a button but not its alt_keycodes
let failNext = null;
svc._rsApiPost = async (path, body) => {
    if (failNext) { const e = failNext; failNext = null; throw e; }
    const acc = accounts[body.user_name];
    if (!acc || acc.token !== body.token) return { status: 'error', status_readable: 'bad token' };
    if (path === '/v1/get_user_settings') {
        calls.get++;
        await wait(5);
        // RobotStreamer sends robots as JSON strings.
        return { status: 'ok', ...acc.settings, robots: [...acc.robots.values()].map(r => JSON.stringify(r)) };
    }
    if (path === '/v2/set_user_settings') {
        calls.set++;
        sentBodies.push(JSON.parse(JSON.stringify(body)));
        await wait(5);
        const error = [{ field: 'stream_key', error: 'stream key is empty' }];
        const next = new Map();
        for (const r of body.robots) {
            const old = acc.robots.get(String(r.robot_id));
            if (!old) continue;
            const kept = { ...old, ...r, robot_desc: old.robot_desc, robot_name: old.robot_name };
            if (String(r.robot_desc).length > 7000 || !RS_OK.test(r.robot_desc) || (refuseWord && r.robot_desc.includes(refuseWord))) {
                error.push({ field: `robot_desc${r.robot_id}`, error: `robot:${r.robot_id} description has something not allowed` });
            } else kept.robot_desc = r.robot_desc;
            if (/REFUSE/.test(r.robot_name)) error.push({ field: `robot_name${r.robot_id}`, error: `robot:${r.robot_id} name not allowed` });
            else kept.robot_name = r.robot_name;
            if (dropKeys && Array.isArray(r.panels)) kept.panels = r.panels.map((pp) => ({ ...pp, button_panels: (pp.button_panels || []).map((row) => ({ ...row,
                buttons: (row.buttons || []).map(({ alt_keycodes, ...b }) => b) })) }));
            next.set(String(r.robot_id), kept);
        }
        acc.robots = next;   // a robot left out is deleted
        return { status: true, error };
    }
    throw new Error('unexpected call ' + path);
};

// ── People, slots, connections ──────────────────────────────────────────────────────
const addUser = async (id, name) => await raw.prepare(`INSERT INTO users (id, username, display_name, email, password_hash, role) OVERRIDING SYSTEM VALUE VALUES (?, ?, ?, ?, 'x', 'streamer')`).run(id, name, name, `${name}@x`);
const slot = async (userId, slug) => Number((await raw.prepare('INSERT INTO managed_streams (user_id, slug, title, stream_key) VALUES (?, ?, ?, ?) RETURNING id').run(userId, slug, slug, `key-${userId}-${slug}`)).lastInsertRowid);
const rsRow = async (userId, slotId, token, robotId, owner) => await raw.prepare(
    'INSERT INTO robotstreamer_integrations (user_id, managed_stream_id, enabled, token, robot_id, owner_name) VALUES (?, ?, 1, ?, ?, ?)').run(userId, slotId, token, robotId, owner);
await addUser(1, 'alex');
await addUser(2, 'sam');
const s42 = await slot(1, 'one'), s43 = await slot(1, 'two'), s44 = await slot(1, 'three');
const s90 = await slot(2, 'sams');
await rsRow(1, s42, TOKEN, '42', 'alex');
await rsRow(1, s43, TOKEN, '43', 'alex');
await rsRow(1, s44, TOKEN, '44', '');   // set up by pasting a token: the name comes from the token's... here, nowhere
await rsRow(2, s90, OTHER_TOKEN, '90', 'sam');
const conn42 = await db.getRobotStreamerIntegrationForStream(1, s42);
const robotIds = () => [...accounts.alex.robots.keys()].sort().join(',');
let now = 1e12;
pages._setClock(() => now);
const later = () => { now += pages.GAP_MS + 1; };

// ── The description check ───────────────────────────────────────────────────────────
const words = (v) => rsSite.check('description', v).map(p => p.words);
assert.deepStrictEqual(rsSite.check('description', 'Hello <br> <img src=https://i.imgur.com/abc.png width=300 height=200> <a href=#top>top</a> <a href=mailto:me>mail</a> <!-- note --> $5 & more!'), [], 'the lab\'s allowed set passes');
assert.deepStrictEqual(rsSite.check('description', 'Say "hi"'), [
    { at: 4, words: 'A quote mark is not allowed there. Leave it out.' },
    { at: 7, words: 'A quote mark is not allowed there. Leave it out.' }], 'a quote mark, in plain words, with where');
assert.ok(words("it's").includes('A quote mark is not allowed there. Leave it out.'));
assert.ok(words('a\nb').includes('A line break is not allowed. Use <br> instead.'));
assert.ok(words('me@site').includes('An @ is not allowed. Leave it out.'));
for (const ch of ['%', ';', '+', '*', '(', ')', '[', ']', '{', '}', '~', '|', '^', '\\', 'é', '😀', '\t']) assert.strictEqual(words(`a${ch}b`).length, 1, `${JSON.stringify(ch)} is refused`);
assert.deepStrictEqual(words('<div>x</div>'), ['The tag <div> is not allowed. RobotStreamer takes only <img>, <br> and <a>.', 'The tag </div> is not allowed. RobotStreamer takes only <img>, <br> and <a>.']);
assert.deepStrictEqual(words('<img src=https://example.com/a.png>'), ['A picture must be on imgur: its address starts with https://i.imgur.com/.']);
assert.deepStrictEqual(words('<img src=https://i.imgur.com/a.png?x=1>'), ['Leave out the ? and what follows it in the picture address.']);
assert.deepStrictEqual(words('<img src=https://i.imgur.com/a.webp>'), ['A picture address must end in .gif, .png or .jpg.']);
assert.deepStrictEqual(words('<img src=https://i.imgur.com/a.gif alt=x>'), ['<img> takes only src, width, height. Leave out alt.']);
assert.deepStrictEqual(words('<img>'), ['A picture needs its address: <img src=https://i.imgur.com/name.png>.']);
assert.deepStrictEqual(words('<a href=#x target=_blank>x</a>'), ['<a> takes only href. Leave out target.']);
assert.deepStrictEqual(words('<br class=x>'), ['<br> takes nothing more. Leave out class.']);
assert.deepStrictEqual(words('<constructor>'), ['The tag <constructor> is not allowed. RobotStreamer takes only <img>, <br> and <a>.']);
assert.deepStrictEqual(words('a <b'), ['This < never closes. End the tag with >, or leave the < out.']);
assert.deepStrictEqual(words('x'.repeat(7001)), ['It is 7001 characters; RobotStreamer takes at most 7000. Take out 1.']);
assert.deepStrictEqual(rsSite.check('description', 'x'.repeat(7000)), []);
assert.deepStrictEqual(rsSite.check('name', 'Emoji 😀 "quotes" @ and %'), [], 'a name takes what RobotStreamer\'s name takes');
assert.strictEqual(rsSite.check('name', 'x'.repeat(141)).length, 1);

// ── syncRobotName: what it did, through the common part ─────────────────────────────
assert.strictEqual(await svc.syncRobotName(conn42, '  New title  '), true);
assert.strictEqual(accounts.alex.robots.get('42').robot_name, 'New title', 'its robot has the title');
assert.strictEqual(robotIds(), '42,43,44', 'no robot is lost');
assert.deepStrictEqual(accounts.alex.robots.get('42').panels, panels, 'buttons kept, sound and alt_keycodes too');
assert.deepStrictEqual(accounts.alex.robots.get('44').panels, panels, 'a robot whose panels came as text keeps them');
assert.strictEqual(accounts.alex.robots.get('43').robot_desc, 'Second page');
assert.strictEqual(accounts.alex.robots.get('42').tts_price, '5');
let sets = calls.set;
assert.strictEqual(await svc.syncRobotName(conn42, 'New title'), true, 'already the title: true');
assert.strictEqual(calls.set, sets, 'and nothing written');
assert.strictEqual(await svc.syncRobotName(conn42, 'Please REFUSE'), false, 'its own refused name is false');
assert.strictEqual(accounts.alex.robots.get('42').robot_name, 'New title');
accounts.alex.robots.get('43').robot_desc = 'bad "old" text';   // another robot's old field RobotStreamer refuses on every save
assert.strictEqual(await svc.syncRobotName(conn42, 'Third title'), true, 'another robot\'s error is not ours');
accounts.alex.robots.get('43').robot_desc = 'Second page';
assert.strictEqual(await svc.syncRobotName({ ...conn42, robot_id: '999' }, 'x'), false, 'a robot not on the account');
assert.strictEqual(await svc.syncRobotName(conn42, '   '), false);
assert.strictEqual(await svc.syncRobotName({ robot_id: '44', token: TOKEN }, 'x'), false, 'no account name: false, as before');

// ── Two at once on one account: both land, nothing lost ─────────────────────────────
later();
const [t1, d1] = await Promise.all([
    svc.syncRobotName(conn42, 'Both one'),
    pages.save({ site: 'robotstreamer', userId: 1, slotId: s43, changes: { description: 'Both two <br> page' } }),
]);
assert.strictEqual(t1, true);
assert.strictEqual(d1.changed, true);
assert.strictEqual(accounts.alex.robots.get('42').robot_name, 'Both one', 'the first save is kept');
assert.strictEqual(accounts.alex.robots.get('43').robot_desc, 'Both two <br> page', 'and the second');
assert.strictEqual(robotIds(), '42,43,44');
const titles = await Promise.all(['A', 'B', 'C'].map(t => svc.syncRobotName(conn42, `Title ${t}`)));
assert.deepStrictEqual(titles, [true, true, true]);
assert.strictEqual(accounts.alex.robots.get('42').robot_name, 'Title C', 'the last title wins');

// ── The routes ──────────────────────────────────────────────────────────────────────
const express = require('express');
const app = express();
app.use(express.json());
app.use('/api/streams', require('../server/profiles-elsewhere/routes'));
const server = await new Promise(r => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
const base = `http://127.0.0.1:${server.address().port}/api/streams/managed`;
const answers = [];
const call = (method, path, user, body) => new Promise((resolve, reject) => {
    const data = body ? JSON.stringify(body) : '';
    const req = http.request(`${base}${path}`, { method, headers: { 'content-type': 'application/json', 'x-test-user': String(user), 'content-length': Buffer.byteLength(data) } }, (res) => {
        let text = '';
        res.on('data', c => { text += c; });
        res.on('end', () => { answers.push(text); resolve({ status: res.statusCode, json: JSON.parse(text || '{}') }); });
    });
    req.on('error', reject);
    req.end(data);
});

delete process.env.LIVE_PAGES_ELSEWHERE;
assert.strictEqual((await call('GET', `/${s42}/elsewhere/robotstreamer`, 1)).status, 404, 'off by default');
process.env.LIVE_PAGES_ELSEWHERE = '1';

let r = await call('GET', `/${s42}/elsewhere/robotstreamer`, 1);
assert.strictEqual(r.status, 200);
assert.deepStrictEqual(r.json.page, { name: 'Title C', description: 'Hello', panels: panels[0].button_panels });
assert.strictEqual(r.json.fields.description.max, 7000);
assert.deepStrictEqual(Object.keys(r.json.fields.description.tags), ['img', 'br', 'a']);

// Another person's slot: refused before any call to RobotStreamer.
const before = { ...calls };
for (const [m, p, b] of [['GET', `/${s42}/elsewhere/robotstreamer`], ['PUT', `/${s42}/elsewhere/robotstreamer`, { description: 'mine now' }],
    ['POST', `/${s42}/elsewhere/robotstreamer/take-back`, { field: 'description' }]]) {
    r = await call(m, p, 2, b);
    assert.strictEqual(r.status, 403, `${m} another person's slot`);
}
assert.deepStrictEqual(calls, before, 'no call for another person\'s slot');
assert.strictEqual(accounts.alex.robots.get('42').robot_desc, 'Hello');
assert.strictEqual((await call('GET', `/${s42}/elsewhere/twitter`, 1)).status, 404);

// Our check: plain words, nothing sent, never a double quote.
sets = calls.set;
r = await call('PUT', `/${s42}/elsewhere/robotstreamer`, 1, { description: 'Say "hi" <div>' });
assert.strictEqual(r.status, 400);
assert.strictEqual(r.json.error, 'A quote mark is not allowed there. Leave it out.');
assert.deepStrictEqual(r.json.problems.map(p => p.at), [4, 7, 9]);
assert.strictEqual(calls.set, sets, 'nothing sent');

// A save, then one a minute.
later();
r = await call('PUT', `/${s42}/elsewhere/robotstreamer`, 1, { description: 'Welcome <br> <img src=https://i.imgur.com/abc.png>' });
assert.strictEqual(r.status, 200);
assert.deepStrictEqual(r.json, { changed: true, page: { name: 'Title C', description: 'Welcome <br> <img src=https://i.imgur.com/abc.png>', panels: panels[0].button_panels } });
r = await call('PUT', `/${s43}/elsewhere/robotstreamer`, 1, { description: 'Too soon' });
assert.strictEqual(r.status, 429, 'one save a minute per account, across its slots');
assert.ok(r.json.retry_after > 0 && r.json.retry_after <= 60);
sets = calls.set;
r = await call('PUT', `/${s42}/elsewhere/robotstreamer`, 1, { description: 'Welcome <br> <img src=https://i.imgur.com/abc.png>' });
assert.deepStrictEqual([r.status, r.json.changed, calls.set], [200, false, sets], 'the same text: nothing written, not throttled');

// Refused by RobotStreamer: its words, the old description kept.
later();
refuseWord = 'casino';
r = await call('PUT', `/${s42}/elsewhere/robotstreamer`, 1, { description: 'Free casino' });
refuseWord = null;
assert.strictEqual(r.status, 422);
assert.strictEqual(r.json.error, 'RobotStreamer refused it: description has something not allowed');
assert.deepStrictEqual(r.json.refused, [{ field: 'description', words: 'description has something not allowed' }]);
assert.strictEqual(accounts.alex.robots.get('42').robot_desc, 'Welcome <br> <img src=https://i.imgur.com/abc.png>');

// Take back.
later();
r = await call('POST', `/${s42}/elsewhere/robotstreamer/take-back`, 1, { field: 'description' });
assert.deepStrictEqual([r.status, r.json.page.description], [200, 'Hello'], 'back to the version before');
assert.strictEqual((await call('POST', `/${s42}/elsewhere/robotstreamer/take-back`, 1, { field: 'description' })).status, 409, 'nothing more to take back');

// A failure that would name the token does not.
failNext = new Error(`socket hang up for ${TOKEN}`);
r = await call('GET', `/${s42}/elsewhere/robotstreamer`, 1);
assert.strictEqual(r.status, 502);
failNext = new Error(`timeout ${TOKEN}`);
assert.strictEqual(await svc.syncRobotName(conn42, 'Logged title'), false);

// ── Button rows ─────────────────────────────────────────────────────────────────────
r = await call('GET', `/${s42}/elsewhere/robotstreamer`, 1);
assert.deepStrictEqual([r.json.fields.panels.rows, r.json.fields.panels.buttons, r.json.versions.panels], [12, 6, 0]);
later();
r = await call('PUT', `/${s42}/elsewhere/robotstreamer`, 1, { panels: [
    { from: 0, label: 'Drive', buttons: [
        // Sent with a sound of its own: never written, the button keeps the one it had.
        { from: [0, 0], label: 'Forward', command: 'f', price: '5', style: { bg: '2A6DD9', text: 'ffffff' }, sound: 'snd_evil', alt_keycodes: [1] },
        { label: 'Gavel', command: 'gavel', price: 0, style: { bg: 'aa0000', text: 'ffffff' }, sound: 'snd_evil' }] },
    { label: 'Say hi 👋 @all', buttons: [] }] });
assert.strictEqual(r.status, 200, JSON.stringify(r.json));
const newRows = [
    { label: 'Drive', buttons: [
        { keycode: 87, alt_keycodes: [38], sound: 'snd_9', label: 'Forward', command: 'f', price: 5, style: { bg: '2a6dd9', text: 'ffffff' } },
        { label: 'Gavel', command: 'gavel', price: 0, style: { bg: 'aa0000', text: 'ffffff' } }] },
    { label: 'Say hi 👋 @all', buttons: [] }];
assert.deepStrictEqual(accounts.alex.robots.get('42').panels, [{ button_panels: newRows }], 'what was typed, and what we do not know kept as it was');
assert.deepStrictEqual(r.json.page.panels, newRows);
assert.deepStrictEqual(accounts.alex.robots.get('44').panels, panels, 'another robot\'s buttons untouched');
assert.deepStrictEqual(accounts.alex.robots.get('43').panels, []);
assert.strictEqual(accounts.alex.robots.get('42').robot_desc, 'Hello', 'the description untouched');
sets = calls.set;
later();
r = await call('PUT', `/${s42}/elsewhere/robotstreamer`, 1, { panels: [{ label: 'x', buttons: [{ label: '', command: 'go', price: -1, style: { bg: 'red' } }] }] });
assert.strictEqual(r.status, 400);
assert.deepStrictEqual(r.json.problems.map(p => [p.at, p.words]), [
    [{ row: 1, button: 1 }, 'Row 1, button 1: the label is empty. Type one.'],
    [{ row: 1, button: 1 }, 'Row 1, button 1: the price is a whole number from 0 to 1000000.'],
    [{ row: 1, button: 1 }, 'Row 1, button 1: the colour is six hex digits, like 2a6dd9.']], 'plain words, with the row and button');
r = await call('PUT', `/${s42}/elsewhere/robotstreamer`, 1, { panels: Array.from({ length: 13 }, () => ({ label: 'Headline', buttons: [] })) });
assert.deepStrictEqual([r.status, r.json.error], [400, 'At most 12 rows. Take out 1.']);
r = await call('PUT', `/${s42}/elsewhere/robotstreamer`, 1, { panels: [{ label: '', buttons: [] }] });
assert.deepStrictEqual([r.status, r.json.error], [400, 'Row 1: the label is empty. Type one.'], 'a headline needs its words');
r = await call('PUT', `/${s42}/elsewhere/robotstreamer`, 1, { panels: [{ label: 'a', buttons: [{ label: '<b>', command: 'x', style: {} }] }] });
assert.deepStrictEqual([r.status, r.json.error], [400, 'Row 1, button 1: leave < and > out of the label.']);
assert.strictEqual(calls.set, sets, 'nothing sent for a problem');

// The check as you type: our rules, no call to RobotStreamer.
const quietCalls = { ...calls };
r = await call('POST', `/${s42}/elsewhere/robotstreamer/check`, 1, { field: 'description', value: 'it"s <img src=https://example.com/a.png>' });
assert.deepStrictEqual(r.json.problems, [
    { at: 2, words: 'A quote mark is not allowed there. Leave it out.' },
    { at: 5, words: 'A picture must be on imgur: its address starts with https://i.imgur.com/.' }]);
r = await call('POST', `/${s42}/elsewhere/robotstreamer/check`, 1, { field: 'panels', value: [{ label: 'ok', buttons: [] }] });
assert.deepStrictEqual(r.json.problems, []);
assert.strictEqual((await call('POST', `/${s42}/elsewhere/robotstreamer/check`, 1, { field: 'stream_key', value: 'x' })).status, 400);
assert.deepStrictEqual(calls, quietCalls, 'checking calls nobody');

// A restart keeps the versions: Take back from a fresh module puts the rows back whole.
delete require.cache[require.resolve('../server/profiles-elsewhere/index')];
const fresh = require('../server/profiles-elsewhere/index');
fresh._setClock(() => now);
assert.notStrictEqual(fresh, pages);
const seen = await fresh.read({ site: 'robotstreamer', userId: 1, slotId: s42 });
assert.strictEqual(seen.versions.panels, 1, 'the version before the rows were saved, kept in the database');
later();
assert.strictEqual((await fresh.takeBack({ site: 'robotstreamer', userId: 1, slotId: s42, field: 'panels' })).changed, true);
assert.deepStrictEqual(accounts.alex.robots.get('42').panels, panels, 'Take back after a restart: the rows as they were, sound and alt_keycodes too');
await assert.rejects(fresh.takeBack({ site: 'robotstreamer', userId: 2, slotId: s42, field: 'panels' }), { status: 403 });

// Five versions at most.
for (let i = 0; i < 7; i++) { later(); await fresh.save({ site: 'robotstreamer', userId: 1, slotId: s43, changes: { description: `Version ${i}` } }); }
const keptRows = await raw.prepare("SELECT value FROM page_elsewhere_versions WHERE user_id = 1 AND field = 'description' AND page_ref LIKE '%/43' ORDER BY id DESC").all();
assert.deepStrictEqual(keptRows.map(k => JSON.parse(k.value)), ['Version 5', 'Version 4', 'Version 3', 'Version 2', 'Version 1'], 'the five before the last save');

// Keys only: a keyless "Steer the game" row there, taken out and added again as the preset (the same labels,
// commands, prices and colours, with the arrows and W S A D): written, and read back with its keys.
const STEER_KEYS = [['Forward', 'forward', 38, 87], ['Back', 'back', 40, 83], ['Harvest', 'harvest', 32]];
const keyless = { label: 'Steer the game', buttons: STEER_KEYS.map(([label, command]) => ({ label, command, price: 0, style: { bg: '', text: '' } })) };
const preset = { label: 'Steer the game', buttons: STEER_KEYS.map(([label, command, keycode, alt]) => ({ label, command, price: 0, keycode, ...(alt ? { alt_keycodes: [alt] } : {}), style: { bg: '', text: '' } })) };
const drive = { from: 0, label: 'Drive', buttons: [{ from: [0, 0], label: 'Fwd', command: 'f', price: 0, style: { bg: '222222', text: 'ffffff' } }] };
const keysThere = () => accounts.alex.robots.get('42').panels[0].button_panels[1].buttons.map((b) => [b.keycode, b.alt_keycodes]);
accounts.alex.robots.get('42').panels = [{ button_panels: [JSON.parse(JSON.stringify(panels[0].button_panels[0])), JSON.parse(JSON.stringify(keyless))] }];
later();
sets = calls.set;
let keysOut = await fresh.save({ site: 'robotstreamer', userId: 1, slotId: s42, changes: { panels: [drive, preset] } });
assert.deepStrictEqual([keysOut.changed, calls.set], [true, sets + 1], 'keys-only: a save that only gives the buttons their keys is written');
assert.deepStrictEqual(keysThere(), [[38, [87]], [40, [83]], [32, undefined]], 'keys-only: and the page there has them');
later();
sets = calls.set;
keysOut = await fresh.save({ site: 'robotstreamer', userId: 1, slotId: s42, changes: { panels: [drive, { from: 1, label: 'Steer the game',
    buttons: preset.buttons.map(({ keycode, alt_keycodes, ...b }, i) => ({ ...b, from: [1, i] })) }] } });
assert.deepStrictEqual([keysOut.changed, calls.set], [false, sets], 'keys-only: the same keys kept from the buttons there: nothing written');
keysOut = await fresh.save({ site: 'robotstreamer', userId: 1, slotId: s42, changes: { panels: [drive, { ...preset, buttons: preset.buttons.map((b) => ({ ...b, keycode: String(b.keycode) })) }] } });
assert.deepStrictEqual([keysOut.changed, calls.set], [false, sets], 'keys-only: the same keys sent again (a keycode as text too): nothing written');
accounts.alex.robots.get('42').panels = [{ button_panels: [JSON.parse(JSON.stringify(panels[0].button_panels[0])), JSON.parse(JSON.stringify(keyless))] }];
later();
dropKeys = true;
await assert.rejects(fresh.save({ site: 'robotstreamer', userId: 1, slotId: s42, changes: { panels: [drive, preset] } }),
    (e) => e.status === 502 && /did not keep your panels/.test(e.message), 'keys-only: a page there that dropped the alternatives is said as not kept');
dropKeys = false;
accounts.alex.robots.get('42').panels = panels;

// A single save for rows and their actions: never publish rows after a failed mapping write.
const pairPath = `/${s42}/elsewhere/robotstreamer/panels-and-presses`;
const pair = { panels: [preset], page_ref: rsSite.pageKey(conn42),
    presses: { on: false, cooldown: 0, commands: { forward: { label: 'Forward', does: 'stage', stage: 'up' } } } };
const readChoice = () => require('../server/integrations/rs-presses').read(1, s42);
const originalChoice = await readChoice();
later();
sets = calls.set;
assert.strictEqual((await call('PUT', pairPath, 2, pair)).status, 403);
assert.strictEqual((await call('PUT', pairPath, 1, { ...pair, presses: { ...pair.presses, cooldown: -1 } })).status, 400);
const putChoice = db.upsertRobotStreamerIntegration;
try {
    db.upsertRobotStreamerIntegration = async () => { throw new Error('mapping unavailable'); };
    r = await call('PUT', pairPath, 1, pair);
    assert.ok(r.status >= 500, 'failed Live save is reported');
} finally { db.upsertRobotStreamerIntegration = putChoice; }
assert.strictEqual(calls.set, sets, 'no rows sent on a failed Live write');
const sendRows = rsSite.write;
try {
    rsSite.write = async () => [{ words: 'not saved' }];
    assert.strictEqual((await call('PUT', pairPath, 1, pair)).status, 422);
} finally { rsSite.write = sendRows; }
assert.deepStrictEqual(await readChoice(), originalChoice, 'refused rows roll back the action');
later();
r = await call('PUT', pairPath, 1, pair);
assert.deepStrictEqual([r.status, calls.set, r.json.presses, await readChoice()], [200, sets + 1, pair.presses, pair.presses]);
assert.strictEqual(accounts.alex.robots.get('42').panels[0].button_panels[0].buttons[0].command, 'forward');
const sameRows = { ...pair, presses: { ...pair.presses, cooldown: 2 } };
assert.strictEqual((await call('PUT', pairPath, 1, sameRows)).status, 200);
assert.deepStrictEqual([calls.set, await readChoice()], [sets + 1, sameRows.presses], 'unchanged rows still save actions');
later();
try {
    rsSite.write = async (...args) => { await sendRows(...args); throw new Error('reply lost'); };
    r = await call('PUT', pairPath, 1, { ...pair, panels: [keyless] });
    assert.deepStrictEqual([r.status, calls.set, await readChoice()], [200, sets + 2, pair.presses], 'lost reply: verify, do not resend');
} finally { rsSite.write = sendRows; }

assert.strictEqual(robotIds(), '42,43,44', 'no robot was ever lost');
assert.deepStrictEqual([...accounts.sam.robots.keys()], ['90'], 'nobody else\'s account was written');
for (const b of sentBodies) for (const rb of b.robots) {
    if (String(rb.robot_id) !== '43' || !rb.robot_desc.includes('old')) assert.ok(!rb.robot_desc.includes('"'), 'a double quote is never sent');
}
for (const text of [...logged, ...answers]) {
    assert.ok(!text.includes(TOKEN) && !text.includes(OTHER_TOKEN), `no token in a log or an answer: ${text.slice(0, 80)}`);
}
assert.ok(logged.some(l => l.includes('Title sync not confirmed') && l.includes('…')), 'the failure is logged, token cut');

// The versions go with the account: in the person's export (without a token), erased with them, nobody else's touched.
const accountData = require('../server/auth/account-data');
await raw.prepare("INSERT INTO page_elsewhere_versions (user_id, site, page_ref, field, value) VALUES (2, 'robotstreamer', 'robotstreamer:sam/90', 'name', '\"Sam\"')").run();
const part = await accountData.exportPart(raw, 1);
const file = part.files.find(f => f.name === 'page_elsewhere_versions.json');
assert.ok(file && file.content.length >= 6 && file.content.every(v => v.page_ref && v.field && 'value' in v && Number(v.user_id) === 1), 'in the export');
assert.ok(!JSON.stringify(part).includes(TOKEN), 'no token in the export');
await accountData.eraseUsers(raw, [1]);
const left = await raw.prepare('SELECT user_id FROM page_elsewhere_versions ORDER BY id').all();
assert.deepStrictEqual(left.map(v => Number(v.user_id)), [2], 'erased with the account, the other person\'s kept');

server.close();
quiet('pages-elsewhere-robotstreamer: ok');
process.exit(0);
})().catch((err) => { quiet(err); process.exit(1); });
