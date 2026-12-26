'use strict';
// Chat's guest labels (plan 139, CHAT_GUEST_LABELS, off until set): a guest's line says Guest-7Q4KM, the name for one
// room for one day, and carries no anon_id. Before the switch is turned on, Live's moderation has to work from the label:
//   - the chat page and the kiosk give a label line the guest menu (not a profile looked up by that name);
//   - Ban from stream and Delete all messages find the guest by the label in Chat's presence list, in that room only,
//     keep the anon id in the ban row and the audit, and never answer the moderator with the anon id;
//   - a label is read only from a fresh snapshot of today (a failed poll keeps the old one), and a label two guests in
//     one room hold names no one (409);
//   - a line forwarded from another room takes its own room into Admin Tools, Ban from stream/site and Delete all.
const assert = require('assert');
const fs = require('fs');
const http = require('http');
const path = require('path');
const vm = require('vm');

process.env.NODE_ENV = 'test';

// 1. The chat page's and the kiosk's guest test (public/js/chat-shared.js).
const sandbox = { window: {}, console };
sandbox.window.window = sandbox.window;
vm.runInNewContext(fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'chat-shared.js'), 'utf8'), sandbox);
const { isGuestLine } = sandbox.window.OpenVibeChat;
assert.strictEqual(isGuestLine({ username: 'Guest-7Q4KM', message: 'hi' }), true, 'a label line with no anon_id is a guest');
assert.strictEqual(isGuestLine({ username: 'guest-7q4km' }), true, 'in any case');
assert.strictEqual(isGuestLine({ username: 'anon9', anon_id: 'anon9' }), true, 'the anon number, as before');
assert.strictEqual(isGuestLine({ username: 'anon9' }), true);
assert.strictEqual(isGuestLine({ username: 'Guest-7Q4KM', user_id: 5 }), false, 'an account named like a label is an account');
assert.strictEqual(isGuestLine({ username: '[Twitch] Guest-7Q4KM', source_platform: 'twitch' }), false, 'a relayed name is a relay');
assert.strictEqual(isGuestLine({ username: 'guestfan' }), false);
assert.strictEqual(isGuestLine({ username: 'Guest-7Q4KMX' }), false);
const chatJs = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'chat.js'), 'utf8');
assert.match(chatJs, /const isAnon = displayName\.startsWith\('anon'\) \|\| OpenVibeChat\.isGuestLine\(msg\);/, 'the chat line marks a label line data-anon');
assert.match(fs.readFileSync(path.join(__dirname, '..', 'public', 'kiosk.html'), 'utf8'), /const isAnon=OpenVibeChat\.isGuestLine\(m\);/, 'the kiosk too');
// Ban from site and Admin Tools look a guest's address up with the room, so a label can be found (chat.js anonIpPath).
const fnSrc = (head) => {
    const m = chatJs.match(new RegExp(`^${head.replace(/[()]/g, '\\$&')}[\\s\\S]*?^\\}`, 'm'));
    assert.ok(m, `chat.js has ${head}`);
    return m[0];
};
const roomOrSrc = chatJs.match(/^const _roomOr = .*$/m)[0];
const anonIpSrc = fnSrc('function anonIpPath(anonName, room) {');
const anonIpPath = (onScreen, name, room) => vm.runInNewContext(`${roomOrSrc}\n${anonIpSrc}; anonIpPath(name, room)`, { chatStreamId: onScreen, name, room });
assert.strictEqual(anonIpPath(42, 'Guest-7Q4KM'), '/mod/ip/anon/Guest-7Q4KM?stream_id=42', 'no line room given: the room on screen');
assert.strictEqual(anonIpPath(null, 'anon9'), '/mod/ip/anon/anon9');
assert.strictEqual(anonIpPath(42, 'Guest-7Q4KM', '77'), '/mod/ip/anon/Guest-7Q4KM?stream_id=77', "the clicked line's room, not the room on screen");
assert.strictEqual(anonIpPath(42, 'Guest-7Q4KM', ''), '/mod/ip/anon/Guest-7Q4KM', 'a line said in no stream room: no room, never the one on screen');

// The line keeps its room: a crossfeed line always (its source stream, '' when none), a room line when it says one.
const lineRoomSrc = `${fnSrc('function chatLineRoom(msg) {')}\n${fnSrc('function chatLineRoomFor(msgEl) {')}`;
const lineRoom = (expr, ctx) => vm.runInNewContext(`${lineRoomSrc}; ${expr}`, ctx);
assert.strictEqual(lineRoom('chatLineRoom(m)', { m: { source_stream_id: 77, stream_id: 77 } }), '77');
assert.strictEqual(lineRoom('chatLineRoom(m)', { m: { stream_id: 5 } }), '5');
assert.strictEqual(lineRoom('chatLineRoom(m)', { m: { stream_channel: 'desk' } }), '');
assert.strictEqual(lineRoom('chatLineRoomFor(el)', { chatStreamId: 42, el: { dataset: { room: '77' } } }), '77');
assert.strictEqual(lineRoom('chatLineRoomFor(el)', { chatStreamId: 42, el: { dataset: { room: '' } } }), '', 'a forwarded global line has no room');
assert.strictEqual(lineRoom('chatLineRoomFor(el)', { chatStreamId: 42, el: { dataset: {} } }), '42', 'a line with no room of its own: the room on screen');
assert.match(fnSrc('function _buildCrossfeedEl(msg) {'), /el\.dataset\.room = chatLineRoom\(msg\);/, 'a crossfeed line carries its room');
assert.match(fnSrc('function buildChatMessageEl(msg, opts = {}) {'), /if \(chatLineRoom\(msg\)\) el\.dataset\.room = chatLineRoom\(msg\);/, 'a room line carries its own');
assert.match(fnSrc('function showChatContextMenu(event) {'), /menu\.dataset\.room = chatLineRoomFor\(msgEl\);/, 'the menu takes the clicked line\'s room');
assert.match(fnSrc('function renderAnonContextMenu(menu, username, userId) {'), /kind: 'anon', username, userId, room: menu\.dataset\.room,/, 'and gives it to the guest menu');

// The guest menu hands that room to every action on the guest.
const menuHtml = sandbox.window.OpenVibeChat.buildUserMenu({ kind: 'anon', username: 'Guest-7Q4KM', room: '77', msgId: 3,
    ctx: { currentUser: { id: 1, capabilities: { moderate_global: true, view_ip_info: true, manage_site_bans: true } }, chatStreamId: 42, canMod: true } });
for (const call of ['ctxDeleteAllAnonMessages(this.dataset.username, this.dataset.room)', 'ctxAdminTools(this.dataset.username, null, this.dataset.username, this.dataset.room)',
    'ctxStreamBan(this.dataset.username, null, this.dataset.username, this.dataset.room)', 'ctxGlobalBanAnon(this.dataset.username, this.dataset.room)']) {
    const btn = menuHtml.split('<button').find((b) => b.includes(call));
    assert.ok(btn && btn.includes('data-room="77"'), `the button for ${call} carries the line's room`);
}
assert.ok(!sandbox.window.OpenVibeChat.buildUserMenu({ kind: 'anon', username: 'anon9', ctx: { currentUser: { id: 1, capabilities: { view_ip_info: true } } } }).includes('data-room'),
    'no room given: no data-room, the actions use the room on screen');

// The actions send it: Admin Tools, Ban from site, Ban from stream and Delete all, viewing stream 42 on a line from 77.
const clientCalls = [];
const actionCtx = {
    chatStreamId: 42, currentUser: { capabilities: { moderate_global: true } },
    dismissContextMenu() {}, closeModal() {}, confirm: () => true, toast() {}, esc: String, removeUserMessagesFromDom() {}, renderAdminToolsAnon() {},
    document: { getElementById: () => ({ classList: { add() {} }, querySelector: () => ({}), set innerHTML(v) {} }) },
    api: (p, o) => { clientCalls.push({ path: p, body: o && o.body }); return Promise.resolve({ current_ip: null, count: 0 }); },
};
vm.createContext(actionCtx);
vm.runInContext([roomOrSrc, anonIpSrc, fnSrc('async function ctxAdminTools(username, userId, anonId, room) {'), fnSrc('function ctxGlobalBanAnon(anonName, room) {'),
    fnSrc('function ctxStreamBan(username, userId, anonId, room) {'), fnSrc('function ctxDeleteAllAnonMessages(anonId, room) {'),
    'this.ctxAdminTools = ctxAdminTools; this.ctxGlobalBanAnon = ctxGlobalBanAnon; this.ctxStreamBan = ctxStreamBan; this.ctxDeleteAllAnonMessages = ctxDeleteAllAnonMessages;'].join('\n'), actionCtx);

(async () => {
    const db = require('../server/db/database');
    await db.initDb();
    const raw = db.getDb();
    const auth = require('../server/auth/auth');
    auth.requireAuth = (req, res, next) => {
        const id = Number(req.headers['x-test-user'] || 0);
        db.getUserById(id).then((u) => { if (!u) return res.status(401).json({ error: 'Authentication required' }); req.user = u; req.authSource = 'network'; next(); }).catch(next);
    };
    // One database serves the whole run: ids come from the table and names are this run's own.
    const tag = Date.now().toString(36);
    const addUser = async (name, role) => Number((await raw.prepare(
        `INSERT INTO users (username, display_name, email, password_hash, role) VALUES (?, ?, ?, 'x', ?) RETURNING id`)
        .get(`${name}${tag}`, name, `${name}${tag}@x`, role)).id);
    const gmod = await addUser('modmax', 'global_mod');
    const host1 = await addUser('hostha', 'streamer');
    const host2 = await addUser('hostho', 'streamer');
    await db.createChannel({ user_id: host1, title: 'Ha TV' });
    await db.createChannel({ user_id: host2, title: 'Ho TV' });
    const s1 = Number((await db.createStream({ user_id: host1, channel_id: (await db.getChannelByUserId(host1)).id, title: 'One' })).lastInsertRowid);
    const s2 = Number((await db.createStream({ user_id: host2, channel_id: (await db.getChannelByUserId(host2)).id, title: 'Two' })).lastInsertRowid);

    // Chat's presence snapshot with labels on (OpenVibe.Chat server/chat/presence.js): the anon id and the label.
    const client = require('../server/chat/chat-client');
    client.available = () => true;
    const anonsNow = [
        { anon_id: 'anon9', ip: '203.0.113.9', stream_id: s1, label: 'Guest-7Q4KM' },
        { anon_id: 'anon12', ip: '203.0.113.12', stream_id: s2, label: 'Guest-AB12C' },
    ];
    let snapshot = { anons: anonsNow };
    client.presence = async () => {
        if (snapshot instanceof Error) throw snapshot;
        return { at: new Date(Date.now()).toISOString(), total: 2, streams: {}, slow_mode: {}, users: [], ...snapshot };
    };
    const delivery = require('../server/chat/chat-delivery');
    const moderated = [], disconnected = [], audited = [];
    delivery.moderate = async (action, fields) => { moderated.push({ action, ...fields }); return { ids: [1, 2] }; };
    delivery.disconnect = async (who) => { disconnected.push(who); };
    delivery.logModeration = async (row) => { audited.push(row); };
    await delivery.pollPresence();

    // 2. The lookup: by label in its own room only, never without a room; the anon id still works.
    assert.deepStrictEqual(delivery.findClientByAnonId('guest-7q4km', s1), { anonId: 'anon9', ip: '203.0.113.9', streamId: s1, user: null });
    assert.strictEqual(delivery.findClientByAnonId('Guest-7Q4KM', s2), null, 'the label names no one in another room');
    assert.strictEqual(delivery.findClientByAnonId('Guest-7Q4KM'), null, 'a label without a room names no one');
    assert.strictEqual(delivery.findClientByAnonId('anon9').anonId, 'anon9');

    const express = require('express');
    const app = express();
    app.use(express.json());
    app.use('/api/mod', require('../server/admin/mod-routes'));
    const server = http.createServer(app).listen(0);
    const call = (p, user, body) => new Promise((resolve, reject) => {
        const req = http.request({ port: server.address().port, path: p, method: body === undefined ? 'GET' : 'POST', headers: { 'content-type': 'application/json', 'x-test-user': String(user) } }, (res) => {
            let text = '';
            res.on('data', (c) => { text += c; });
            res.on('end', () => resolve({ status: res.statusCode, text, json: JSON.parse(text || 'null') }));
        });
        req.on('error', reject);
        req.end(body === undefined ? undefined : JSON.stringify(body));
    });
    const bansOf = (sid) => raw.prepare('SELECT stream_id, anon_id, ip_address, banned_by FROM bans WHERE stream_id = ? ORDER BY id').all(sid);

    try {
        // 3. Ban from stream, by the label the streamer sees in their own room.
        let r = await call('/api/mod/stream-ban', host1, { stream_id: s1, anon_id: 'Guest-7Q4KM', reason: 'Banned via chat' });
        assert.strictEqual(r.status, 200, r.text);
        assert.strictEqual(r.json.message, 'Guest-7Q4KM banned from stream');
        assert.ok(!r.text.includes('anon9') && !r.text.includes('203.0.113.9'), 'the answer shows neither the anon id nor the address');
        assert.deepStrictEqual(await bansOf(s1), [{ stream_id: s1, anon_id: 'anon9', ip_address: '203.0.113.9', banned_by: host1 }], 'the ban row keeps the anon id and the address');
        assert.deepStrictEqual(disconnected.pop(), { ip: '203.0.113.9', streamId: s1 });
        assert.strictEqual(audited.pop().details.anon_id, 'anon9');

        // A label from another room, or one nobody holds, bans nothing.
        r = await call('/api/mod/stream-ban', gmod, { stream_id: s1, anon_id: 'Guest-AB12C' });
        assert.strictEqual(r.status, 404);
        assert.strictEqual(r.json.error, 'Guest-AB12C is not in this chat now');
        assert.strictEqual((await bansOf(s1)).length, 1);
        assert.strictEqual((await call('/api/mod/stream-ban', host1, { stream_id: s2, anon_id: 'Guest-AB12C' })).status, 403, 'still only in a stream they moderate');
        assert.strictEqual((await bansOf(s2)).length, 0);

        // The anon id works as before.
        assert.strictEqual((await call('/api/mod/stream-ban', gmod, { stream_id: s2, anon_id: 'anon12' })).status, 200);
        assert.strictEqual((await bansOf(s2))[0].anon_id, 'anon12');

        // 4. Delete all messages, by the label: Chat gets the anon id, in that room.
        r = await call('/api/mod/delete-user-messages', host1, { stream_id: s1, anon_id: 'Guest-7Q4KM' });
        assert.strictEqual(r.status, 200, r.text);
        assert.deepStrictEqual(moderated.pop(), { action: 'delete-anon-messages', anon_id: 'anon9', stream_id: s1, deleted_by: host1 });
        assert.strictEqual(r.json.message, 'Deleted 2 message(s) from guest Guest-7Q4KM');
        assert.ok(!r.text.includes('anon9'));
        assert.strictEqual(audited.pop().details.target, 'anon anon9', 'the audit names the anon id');

        r = await call('/api/mod/delete-user-messages', gmod, { anon_id: 'Guest-7Q4KM' });
        assert.strictEqual(r.status, 404, 'a global mod without a room: the label names no one');
        assert.strictEqual(moderated.length, 0);
        r = await call('/api/mod/delete-user-messages', gmod, { anon_id: 'anon12' });
        assert.strictEqual(r.status, 200);
        assert.deepStrictEqual(moderated.pop(), { action: 'delete-anon-messages', anon_id: 'anon12', stream_id: undefined, deleted_by: gmod });

        // 5. Chat does not answer the delete (down, refused, timed out): not "Deleted 0", the lines are still up.
        const moderate = delivery.moderate;
        delivery.moderate = async () => null;
        const auditsBefore = audited.length;
        r = await call('/api/mod/delete-user-messages', host1, { stream_id: s1, anon_id: 'Guest-7Q4KM' });
        assert.strictEqual(r.status, 503, r.text);
        assert.strictEqual(r.json.error, 'Chat did not confirm the deletion');
        assert.strictEqual(audited.length, auditsBefore, 'nothing is audited as deleted');
        delivery.moderate = async () => ({ ok: true });
        assert.strictEqual((await call('/api/mod/delete-user-messages', gmod, { anon_id: 'anon12' })).status, 503, 'an answer with no ids is no answer');
        delivery.moderate = moderate;

        // 6. Staff's address lookup (Ban from site, Admin Tools): a label in its room, like the ban and the delete.
        r = await call(`/api/mod/ip/anon/Guest-7Q4KM?stream_id=${s1}`, gmod);
        assert.strictEqual(r.status, 200, r.text);
        assert.strictEqual(r.json.current_ip, '203.0.113.9', 'the guest behind the label, found in its room');
        assert.strictEqual(r.json.anon_id, 'anon9');
        r = await call('/api/mod/ip/anon/Guest-7Q4KM', gmod);
        assert.strictEqual(r.status, 404, 'a label without a room names no one');
        assert.strictEqual(r.json.error, 'Guest-7Q4KM is not in this chat now');
        assert.strictEqual((await call(`/api/mod/ip/anon/Guest-7Q4KM?stream_id=${s2}`, gmod)).status, 404, 'nor in another room');
        assert.strictEqual((await call(`/api/mod/ip/anon/Guest-7Q4KM?stream_id=${s1}`, host1)).status, 403, 'still staff only');
        r = await call('/api/mod/ip/anon/anon12', gmod);
        assert.strictEqual(r.status, 200);
        assert.strictEqual(r.json.current_ip, '203.0.113.12', 'an anon id works as before, in any room');

        // 7. Point 1: a stale snapshot. The polls fail (Chat down) and the last snapshot stays, but a minute later a label
        // from it names no one: the guest may have left, so no address, ban or delete goes through it.
        snapshot = new Error('Chat down');
        await delivery.pollPresence();
        const realNow = Date.now;
        const bansBefore = (await bansOf(s1)).length;
        Date.now = () => realNow() + 60000;
        try {
            assert.deepStrictEqual(delivery.findGuestByLabel('Guest-7Q4KM', s1), { reason: 'stale' });
            assert.strictEqual(delivery.findClientByAnonId('Guest-7Q4KM', s1), null);
            r = await call(`/api/mod/ip/anon/Guest-7Q4KM?stream_id=${s1}`, gmod);
            assert.strictEqual(r.status, 503, r.text);
            assert.ok(!r.text.includes('203.0.113.9') && !r.text.includes('anon9'), 'no address from a stale label');
            r = await call('/api/mod/stream-ban', host1, { stream_id: s1, anon_id: 'Guest-7Q4KM' });
            assert.strictEqual(r.status, 503, r.text);
            assert.strictEqual((await bansOf(s1)).length, bansBefore, 'no ban from a stale label');
            r = await call('/api/mod/delete-user-messages', host1, { stream_id: s1, anon_id: 'Guest-7Q4KM' });
            assert.strictEqual(r.status, 503, r.text);
            assert.strictEqual(moderated.length, 0, 'no delete from a stale label');
            assert.strictEqual(delivery.findClientByAnonId('anon9', s1).anonId, 'anon9', 'an anon id is not a label: unchanged');
        } finally { Date.now = realNow; }
        // Chat answers again: the label is found again.
        snapshot = { anons: anonsNow };
        await delivery.pollPresence();
        assert.strictEqual(delivery.findGuestByLabel('Guest-7Q4KM', s1).guest.anonId, 'anon9');
        // A snapshot taken yesterday (UTC) carries yesterday's labels: refused, however fresh its arrival.
        const yesterday = new Date(Date.now() - 86400000).toISOString();
        client.presence = async () => ({ at: yesterday, total: 1, streams: {}, slow_mode: {}, users: [], anons: anonsNow });
        await delivery.pollPresence();
        assert.deepStrictEqual(delivery.findGuestByLabel('Guest-7Q4KM', s1), { reason: 'stale' });
        assert.strictEqual((await call(`/api/mod/ip/anon/Guest-7Q4KM?stream_id=${s1}`, gmod)).status, 503);
        client.presence = async () => {
            if (snapshot instanceof Error) throw snapshot;
            return { at: new Date(Date.now()).toISOString(), total: 2, streams: {}, slow_mode: {}, users: [], ...snapshot };
        };

        // 8. Point 2: two different guests in one room with the same label. Either could be meant: no one is acted on.
        snapshot = { anons: [...anonsNow,
            { anon_id: 'anon40', ip: '198.51.100.40', stream_id: s1, label: 'Guest-ZZ9YX' },
            { anon_id: 'anon41', ip: '198.51.100.41', stream_id: s1, label: 'guest-zz9yx' },
            { anon_id: 'anon50', ip: '198.51.100.50', stream_id: s2, label: 'Guest-QQ7PP' },
            { anon_id: 'anon50', ip: '198.51.100.50', stream_id: s2, label: 'Guest-QQ7PP' },   // one guest, two tabs
        ] };
        await delivery.pollPresence();
        assert.deepStrictEqual(delivery.findGuestByLabel('Guest-ZZ9YX', s1), { reason: 'ambiguous' });
        assert.strictEqual(delivery.findClientByAnonId('Guest-ZZ9YX', s1), null);
        const s1Bans = (await bansOf(s1)).length;
        r = await call('/api/mod/stream-ban', host1, { stream_id: s1, anon_id: 'Guest-ZZ9YX' });
        assert.strictEqual(r.status, 409, r.text);
        assert.strictEqual(r.json.error, 'More than one guest in this chat is named Guest-ZZ9YX now; it cannot say which');
        assert.strictEqual((await bansOf(s1)).length, s1Bans, 'neither guest is banned');
        assert.ok(!disconnected.some((d) => String(d.ip).startsWith('198.51.100.4')), 'neither is disconnected');
        r = await call('/api/mod/delete-user-messages', host1, { stream_id: s1, anon_id: 'Guest-ZZ9YX' });
        assert.strictEqual(r.status, 409, r.text);
        assert.strictEqual(moderated.length, 0, "neither guest's lines are erased");
        r = await call(`/api/mod/ip/anon/Guest-ZZ9YX?stream_id=${s1}`, gmod);
        assert.strictEqual(r.status, 409, r.text);
        assert.ok(!r.text.includes('198.51.100.4'), 'no address of either');
        // One guest with two sockets is one guest.
        assert.strictEqual(delivery.findGuestByLabel('Guest-QQ7PP', s2).guest.anonId, 'anon50');
        r = await call(`/api/mod/ip/anon/Guest-QQ7PP?stream_id=${s2}`, gmod);
        assert.strictEqual(r.status, 200, r.text);
        assert.strictEqual(r.json.current_ip, '198.51.100.50');

        // 9. Point 3: staff view stream s2, where another guest holds Guest-7Q4KM too, and open Admin Tools / Ban from
        // site on a line forwarded from s1. The lookup goes to s1, and finds s1's guest, not s2's.
        snapshot = { anons: [...anonsNow, { anon_id: 'anon60', ip: '198.51.100.60', stream_id: s2, label: 'Guest-7Q4KM' }] };
        await delivery.pollPresence();
        actionCtx.chatStreamId = s2;
        clientCalls.length = 0;
        await actionCtx.ctxAdminTools('Guest-7Q4KM', null, 'Guest-7Q4KM', String(s1));
        await actionCtx.ctxGlobalBanAnon('Guest-7Q4KM', String(s1));
        await new Promise(setImmediate);
        assert.deepStrictEqual(clientCalls.map((c) => c.path), [`/mod/ip/anon/Guest-7Q4KM?stream_id=${s1}`, `/mod/ip/anon/Guest-7Q4KM?stream_id=${s1}`]);
        r = await call(`/api${clientCalls[0].path}`, gmod);
        assert.strictEqual(r.status, 200, r.text);
        assert.strictEqual(r.json.current_ip, '203.0.113.9', "the forwarded line's guest, from its own room");
        assert.strictEqual(r.json.anon_id, 'anon9');
        clientCalls.length = 0;
        actionCtx.ctxStreamBan('Guest-7Q4KM', null, 'Guest-7Q4KM', String(s1));
        actionCtx.ctxDeleteAllAnonMessages('Guest-7Q4KM', String(s1));
        assert.deepStrictEqual(clientCalls.map((c) => [c.path, String(c.body.stream_id)]), [['/mod/stream-ban', String(s1)], ['/mod/delete-user-messages', String(s1)]],
            "Ban from stream and Delete all go to the line's room too");
        // A forwarded global line (no stream room): the label is looked up in no room, never in the room on screen.
        clientCalls.length = 0;
        await actionCtx.ctxAdminTools('Guest-7Q4KM', null, 'Guest-7Q4KM', '');
        actionCtx.ctxStreamBan('Guest-7Q4KM', null, 'Guest-7Q4KM', '');
        assert.deepStrictEqual(clientCalls.map((c) => c.path), ['/mod/ip/anon/Guest-7Q4KM'], 'Admin Tools asks with no room; Ban from stream refuses');
        assert.strictEqual((await call(`/api${clientCalls[0].path}`, gmod)).status, 404);
        console.log('guest-label-moderation: ok');
    } finally {
        server.close();
    }
    process.exit(0);   // the database and the Chat client keep handles open
})().catch((e) => { console.error(e); process.exit(1); });
