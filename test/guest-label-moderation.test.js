'use strict';
// Chat's guest labels (plan 139, CHAT_GUEST_LABELS, off until set): a guest's line says Guest-7Q4KM, the name for one
// room for one day, and carries no anon_id. Before the switch is turned on, Live's moderation has to work from the label:
//   - the chat page and the kiosk give a label line the guest menu (not a profile looked up by that name);
//   - a label names no one by itself (two guests can hold one, and one guest's can pass to another after it left): Ban
//     from stream, Delete all messages, Admin Tools and Ban from site act on the author of the clicked line, which Live
//     reads from Chat now (chat-reads guestLineAuthor), keep the anon id in the ban row and the audit, and never answer
//     the moderator with the anon id;
//   - the line must be the acted-in room's; Chat's presence list is only read, by anon id, for a guest's live address;
//   - a line forwarded from another room takes its own room into all four actions, and Delete all on a line said in no
//     stream room keeps the room on screen (it is never widened to every stream);
//   - Ban from stream is refused when Chat could not enforce it (no address: the guest left), and Delete all by a label
//     on an offline channel's line is refused (Chat cannot keep it to one channel);
//   - after Delete all the page takes down the ids Chat deleted, not every line showing the name.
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
const anonIpSrc = fnSrc('function anonIpPath(anonName, room, msgId) {');
const anonIpPath = (onScreen, name, room, msgId) => vm.runInNewContext(`${roomOrSrc}\n${anonIpSrc}; anonIpPath(name, room, msgId)`, { chatStreamId: onScreen, name, room, msgId });
assert.strictEqual(anonIpPath(42, 'Guest-7Q4KM'), '/mod/ip/anon/Guest-7Q4KM?stream_id=42', 'no line room given: the room on screen');
assert.strictEqual(anonIpPath(null, 'anon9'), '/mod/ip/anon/anon9');
assert.strictEqual(anonIpPath(42, 'Guest-7Q4KM', '77'), '/mod/ip/anon/Guest-7Q4KM?stream_id=77', "the clicked line's room, not the room on screen");
assert.strictEqual(anonIpPath(42, 'Guest-7Q4KM', ''), '/mod/ip/anon/Guest-7Q4KM', 'a line said in no stream room: no room, never the one on screen');
assert.strictEqual(anonIpPath(42, 'Guest-7Q4KM', '77', '3'), '/mod/ip/anon/Guest-7Q4KM?stream_id=77&message_id=3', 'and the clicked line');
assert.strictEqual(anonIpPath(42, 'Guest-7Q4KM', '', '3'), '/mod/ip/anon/Guest-7Q4KM?message_id=3');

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

// The guest menu hands that room and the clicked line to every action on the guest.
const menuHtml = sandbox.window.OpenVibeChat.buildUserMenu({ kind: 'anon', username: 'Guest-7Q4KM', room: '77', msgId: 3,
    ctx: { currentUser: { id: 1, capabilities: { moderate_global: true, view_ip_info: true, manage_site_bans: true } }, chatStreamId: 42, canMod: true } });
for (const call of ['ctxDeleteAllAnonMessages(this.dataset.username, this.dataset.room, this.dataset.msgId)',
    'ctxAdminTools(this.dataset.username, null, this.dataset.username, this.dataset.room, this.dataset.msgId)',
    'ctxStreamBan(this.dataset.username, null, this.dataset.username, this.dataset.room, this.dataset.msgId)',
    'ctxGlobalBanAnon(this.dataset.username, this.dataset.room, this.dataset.msgId)']) {
    const btn = menuHtml.split('<button').find((b) => b.includes(call));
    assert.ok(btn && btn.includes('data-room="77"'), `the button for ${call} carries the line's room`);
    assert.ok(btn.includes('data-msg-id="3"'), `the button for ${call} carries the clicked line`);
}
assert.ok(!sandbox.window.OpenVibeChat.buildUserMenu({ kind: 'anon', username: 'anon9', ctx: { currentUser: { id: 1, capabilities: { view_ip_info: true } } } }).includes('data-room'),
    'no room given: no data-room, the actions use the room on screen');

// The actions send it: Admin Tools, Ban from site, Ban from stream and Delete all, viewing stream 42 on a line from 77.
const clientCalls = [], removedIds = [], removedNames = [], toasts = [], confirms = [];
let apiReply = { current_ip: null, count: 0 };
const actionCtx = {
    chatStreamId: 42, chatChannelUserId: null, currentUser: { capabilities: { moderate_global: true } }, OpenVibeChat: sandbox.window.OpenVibeChat,
    dismissContextMenu() {}, closeModal() {}, confirm: (q) => { confirms.push(q); return true; }, toast: (m, kind) => { toasts.push([m, kind]); }, esc: String, renderAdminToolsAnon() {},
    removeUserMessagesFromDom(o) { removedNames.push(o); }, removeMessagesFromDom(ids) { removedIds.push(ids); },
    document: { getElementById: () => ({ classList: { add() {} }, querySelector: () => ({}), set innerHTML(v) {} }) },
    api: (p, o) => { clientCalls.push({ path: p, body: o && o.body }); return Promise.resolve(apiReply); },
};
vm.createContext(actionCtx);
vm.runInContext([roomOrSrc, anonIpSrc, fnSrc('async function ctxAdminTools(username, userId, anonId, room, msgId) {'), fnSrc('function ctxGlobalBanAnon(anonName, room, msgId) {'),
    fnSrc('function ctxStreamBan(username, userId, anonId, room, msgId) {'), fnSrc('function ctxDeleteAllAnonMessages(anonId, room, msgId) {'),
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
    // This run's own guests where Live's own ip_log is read (one database serves the whole run).
    const n = (Date.now() % 1e7) * 100;
    const anonA = `anon${n + 40}`, anonB = `anon${n + 41}`;
    const anonsNow = [
        { anon_id: 'anon9', ip: '203.0.113.9', stream_id: s1, label: 'Guest-7Q4KM' },
        { anon_id: 'anon12', ip: '203.0.113.12', stream_id: s2, label: 'Guest-AB12C' },
    ];
    let snapshot = { anons: anonsNow };
    const presenceNow = async () => {
        if (snapshot instanceof Error) throw snapshot;
        return { at: new Date(Date.now()).toISOString(), total: 2, streams: {}, slow_mode: {}, users: [], ...snapshot };
    };
    client.presence = presenceNow;
    // Chat's stored lines (OpenVibe.Chat internal-reads messages, a point read by id): the author's anon id beside the row.
    const guestLine = (id, anon_id, stream_id, username) => ({ id, user_id: null, anon_id, username, stream_id, channel_user_id: null, source_platform: null, message: 'hi' });
    const lines = {
        101: guestLine(101, 'anon9', s1, 'Guest-7Q4KM'),
        112: guestLine(112, 'anon12', s2, 'Guest-AB12C'),
        140: guestLine(140, anonA, s1, 'Guest-ZZ9YX'),
        141: guestLine(141, anonB, s1, 'Guest-ZZ9YX'),
        160: guestLine(160, 'anon60', s2, 'Guest-7Q4KM'),
        170: guestLine(170, 'anon9', null, 'Guest-PP3QR'),                                  // said in Global
        175: { ...guestLine(175, 'anon9', null, 'Guest-PP3QR'), channel_user_id: host1 },   // said in host1's offline channel
        176: (({ channel_user_id, ...row }) => row)(guestLine(176, 'anon9', null, 'Guest-PP3QR')),   // Chat did not say the channel
        180: { ...guestLine(180, null, s1, 'Guest-7Q4KM'), user_id: 5 },                    // an account named like a label
        190: { ...guestLine(190, null, s1, 'Guest-7Q4KM'), source_platform: 'twitch' },     // a relayed name
    };
    const lineReads = [];
    let chatAnswers = true;
    client.readMessages = async (q) => {
        lineReads.push(q);
        if (!chatAnswers) return null;
        const row = lines[q.id];
        return { messages: row ? [{ ...row }] : [], max_id: row ? row.id : null };
    };
    const delivery = require('../server/chat/chat-delivery');
    const moderated = [], disconnected = [], audited = [];
    delivery.moderate = async (action, fields) => { moderated.push({ action, ...fields }); return { ids: [1, 2] }; };
    delivery.disconnect = async (who) => { disconnected.push(who); };
    delivery.logModeration = async (row) => { audited.push(row); };
    await delivery.pollPresence();

    // 2. The presence lookup: by label in its own room only, never without a room; the anon id still works.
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
        // 3. Ban from stream, by the label the streamer sees on a line in their own room: that line's author.
        let r = await call('/api/mod/stream-ban', host1, { stream_id: s1, anon_id: 'Guest-7Q4KM', message_id: '101', reason: 'Banned via chat' });
        assert.strictEqual(r.status, 200, r.text);
        assert.deepStrictEqual(lineReads.pop(), { id: 101 }, 'Live asks Chat for the clicked line, by its id');
        assert.strictEqual(r.json.message, 'Guest-7Q4KM banned from stream');
        assert.ok(!r.text.includes('anon9') && !r.text.includes('203.0.113.9'), 'the answer shows neither the anon id nor the address');
        assert.deepStrictEqual(await bansOf(s1), [{ stream_id: s1, anon_id: 'anon9', ip_address: '203.0.113.9', banned_by: host1 }], 'the ban row keeps the anon id and the address');
        assert.deepStrictEqual(disconnected.pop(), { ip: '203.0.113.9', streamId: s1 });
        assert.strictEqual(audited.pop().details.anon_id, 'anon9');

        // A label alone, another room's line, a gone line, an account's or a relay's line: nothing is banned.
        r = await call('/api/mod/stream-ban', host1, { stream_id: s1, anon_id: 'Guest-7Q4KM' });
        assert.strictEqual(r.status, 400, r.text);
        assert.strictEqual(r.json.error, 'Guest-7Q4KM is a guest label: act on it from one of its lines (message_id)');
        r = await call('/api/mod/stream-ban', gmod, { stream_id: s1, anon_id: 'Guest-AB12C', message_id: 112 });
        assert.strictEqual(r.status, 409, r.text);
        assert.strictEqual(r.json.error, 'That line of Guest-AB12C was said in another room');
        r = await call('/api/mod/stream-ban', gmod, { stream_id: s1, anon_id: 'Guest-AB12C', message_id: 999 });
        assert.strictEqual(r.status, 404, r.text);
        assert.strictEqual(r.json.error, 'That line of Guest-AB12C is not in chat now');
        assert.strictEqual((await call('/api/mod/stream-ban', gmod, { stream_id: s1, anon_id: 'Guest-7Q4KM', message_id: 180 })).status, 404, "an account's line is no guest's");
        assert.strictEqual((await call('/api/mod/stream-ban', gmod, { stream_id: s1, anon_id: 'Guest-7Q4KM', message_id: 190 })).status, 404, "nor a relay's");
        assert.strictEqual((await call('/api/mod/stream-ban', gmod, { stream_id: s1, anon_id: 'Guest-7Q4KM', message_id: '1; drop' })).status, 400);
        assert.strictEqual((await bansOf(s1)).length, 1);
        assert.strictEqual((await call('/api/mod/stream-ban', host1, { stream_id: s2, anon_id: 'Guest-AB12C', message_id: 112 })).status, 403, 'still only in a stream they moderate');
        assert.strictEqual((await bansOf(s2)).length, 0);

        // The anon id works as before, with no line.
        assert.strictEqual((await call('/api/mod/stream-ban', gmod, { stream_id: s2, anon_id: 'anon12' })).status, 200);
        assert.strictEqual((await bansOf(s2))[0].anon_id, 'anon12');

        // 4. Delete all messages, by the label on a line: Chat gets that line's author's anon id, in that room.
        r = await call('/api/mod/delete-user-messages', host1, { stream_id: s1, anon_id: 'Guest-7Q4KM', message_id: 101 });
        assert.strictEqual(r.status, 200, r.text);
        assert.deepStrictEqual(moderated.pop(), { action: 'delete-anon-messages', anon_id: 'anon9', stream_id: s1, deleted_by: host1 });
        assert.strictEqual(r.json.message, 'Deleted 2 message(s) from guest Guest-7Q4KM');
        assert.ok(!r.text.includes('anon9'));
        assert.strictEqual(audited.pop().details.target, 'anon anon9', 'the audit names the anon id');

        r = await call('/api/mod/delete-user-messages', gmod, { anon_id: 'Guest-7Q4KM', message_id: 101 });
        assert.strictEqual(r.status, 409, "a global mod with no room: the line is one stream's, the delete is not widened to the site");
        assert.strictEqual((await call('/api/mod/delete-user-messages', gmod, { anon_id: 'Guest-7Q4KM' })).status, 400);
        assert.strictEqual(moderated.length, 0);
        r = await call('/api/mod/delete-user-messages', gmod, { anon_id: 'Guest-PP3QR', message_id: 170 });
        assert.strictEqual(r.status, 200, 'on Global, a Global line: its author, as an anon id is deleted from Global');
        assert.deepStrictEqual(moderated.pop(), { action: 'delete-anon-messages', anon_id: 'anon9', stream_id: undefined, deleted_by: gmod });
        r = await call('/api/mod/delete-user-messages', gmod, { anon_id: 'anon12' });
        assert.strictEqual(r.status, 200);
        assert.deepStrictEqual(moderated.pop(), { action: 'delete-anon-messages', anon_id: 'anon12', stream_id: undefined, deleted_by: gmod });
        // An offline channel's chat has no stream (app-channel initChat(null, owner)), so the page sends no stream_id.
        // Chat deletes a guest's lines in one stream or everywhere, never in one channel: Delete all by a label there
        // would erase that guest's lines in every stream. Refused, nothing deleted; so is a line whose channel Chat did
        // not say.
        r = await call('/api/mod/delete-user-messages', gmod, { anon_id: 'Guest-PP3QR', message_id: 175 });
        assert.strictEqual(r.status, 409, r.text);
        assert.strictEqual(r.json.error, "Delete all for Guest-PP3QR cannot be kept to this channel's chat: delete its lines one by one");
        assert.ok(!r.text.includes('anon9'));
        assert.strictEqual((await call('/api/mod/delete-user-messages', gmod, { anon_id: 'Guest-PP3QR', message_id: 176 })).status, 409);
        assert.strictEqual((await call('/api/mod/delete-user-messages', host1, { stream_id: s1, anon_id: 'Guest-PP3QR', message_id: 175 })).status, 409, 'nor from a stream');
        assert.strictEqual(moderated.length, 0, 'nothing is deleted anywhere');

        // 5. Chat does not answer the delete (down, refused, timed out): not "Deleted 0", the lines are still up.
        const moderate = delivery.moderate;
        delivery.moderate = async () => null;
        const auditsBefore = audited.length;
        r = await call('/api/mod/delete-user-messages', host1, { stream_id: s1, anon_id: 'Guest-7Q4KM', message_id: 101 });
        assert.strictEqual(r.status, 503, r.text);
        assert.strictEqual(r.json.error, 'Chat did not confirm the deletion');
        assert.strictEqual(audited.length, auditsBefore, 'nothing is audited as deleted');
        delivery.moderate = async () => ({ ok: true });
        assert.strictEqual((await call('/api/mod/delete-user-messages', gmod, { anon_id: 'anon12' })).status, 503, 'an answer with no ids is no answer');
        delivery.moderate = moderate;

        // 6. Staff's address lookup (Ban from site, Admin Tools): a label on a line, like the ban and the delete.
        r = await call(`/api/mod/ip/anon/Guest-7Q4KM?stream_id=${s1}&message_id=101`, gmod);
        assert.strictEqual(r.status, 200, r.text);
        assert.strictEqual(r.json.current_ip, '203.0.113.9', 'the guest of the line, found in its room');
        assert.strictEqual(r.json.anon_id, 'anon9');
        r = await call('/api/mod/ip/anon/Guest-7Q4KM', gmod);
        assert.strictEqual(r.status, 400, 'a label with no line names no one');
        assert.ok(!r.text.includes('203.0.113.9') && !r.text.includes('anon9'));
        assert.strictEqual((await call(`/api/mod/ip/anon/Guest-7Q4KM?stream_id=${s2}&message_id=101`, gmod)).status, 409, "nor another room's line");
        assert.strictEqual((await call(`/api/mod/ip/anon/Guest-7Q4KM?stream_id=${s1}&message_id=101`, host1)).status, 403, 'still staff only');
        r = await call('/api/mod/ip/anon/anon12', gmod);
        assert.strictEqual(r.status, 200);
        assert.strictEqual(r.json.current_ip, '203.0.113.12', 'an anon id works as before, in any room');

        // 7. Point 1: nothing is read from a list that may be old. Chat does not answer the line read: a 503, no one is
        // acted on, no address is shown.
        chatAnswers = false;
        const bansBefore = (await bansOf(s1)).length;
        r = await call(`/api/mod/ip/anon/Guest-7Q4KM?stream_id=${s1}&message_id=101`, gmod);
        assert.strictEqual(r.status, 503, r.text);
        assert.ok(!r.text.includes('203.0.113.9') && !r.text.includes('anon9'), 'no address without the line');
        assert.strictEqual((await call('/api/mod/stream-ban', host1, { stream_id: s1, anon_id: 'Guest-7Q4KM', message_id: 101 })).status, 503);
        assert.strictEqual((await bansOf(s1)).length, bansBefore, 'no ban without the line');
        assert.strictEqual((await call('/api/mod/delete-user-messages', host1, { stream_id: s1, anon_id: 'Guest-7Q4KM', message_id: 101 })).status, 503);
        assert.strictEqual(moderated.length, 0, 'no delete without the line');
        chatAnswers = true;
        // The presence label lookup (findClientByAnonId) still reads a label only from a fresh snapshot of today.
        snapshot = new Error('Chat down');
        await delivery.pollPresence();
        const realNow = Date.now;
        Date.now = () => realNow() + 60000;
        try {
            assert.deepStrictEqual(delivery.findGuestByLabel('Guest-7Q4KM', s1), { reason: 'stale' });
            assert.strictEqual(delivery.findClientByAnonId('Guest-7Q4KM', s1), null);
            assert.strictEqual(delivery.findClientByAnonId('anon9', s1).anonId, 'anon9', 'an anon id is not a label: unchanged');
            r = await call(`/api/mod/ip/anon/Guest-7Q4KM?stream_id=${s1}&message_id=101`, gmod);
            assert.strictEqual(r.status, 200, r.text);
            assert.strictEqual(r.json.anon_id, 'anon9', "the line's author comes from Chat now, not from the old list");
        } finally { Date.now = realNow; }
        snapshot = { anons: anonsNow };
        const yesterday = new Date(Date.now() - 86400000).toISOString();
        client.presence = async () => ({ at: yesterday, total: 1, streams: {}, slow_mode: {}, users: [], anons: anonsNow });
        await delivery.pollPresence();
        assert.deepStrictEqual(delivery.findGuestByLabel('Guest-7Q4KM', s1), { reason: 'stale' }, "a snapshot of yesterday carries yesterday's labels");
        client.presence = presenceNow;

        // 8. Point 2: guests A and B in one room hold the same label. Each line names its own author, and once A has
        // left (B still here, still holding the label), A's still-visible line still names A: never B.
        await raw.prepare(`INSERT INTO ip_log (anon_id, ip_address, action) VALUES (?, ?, 'chat')`).run(anonA, '198.51.100.40');
        snapshot = { anons: [...anonsNow,
            { anon_id: anonA, ip: '198.51.100.40', stream_id: s1, label: 'Guest-ZZ9YX' },
            { anon_id: anonB, ip: '198.51.100.41', stream_id: s1, label: 'guest-zz9yx' },
        ] };
        await delivery.pollPresence();
        assert.deepStrictEqual(delivery.findGuestByLabel('Guest-ZZ9YX', s1), { reason: 'ambiguous' }, 'by label alone it cannot say which');
        assert.strictEqual((await call(`/api/mod/ip/anon/Guest-ZZ9YX?stream_id=${s1}&message_id=140`, gmod)).json.anon_id, anonA);
        assert.strictEqual((await call(`/api/mod/ip/anon/Guest-ZZ9YX?stream_id=${s1}&message_id=141`, gmod)).json.anon_id, anonB);
        snapshot = { anons: [...anonsNow, { anon_id: anonB, ip: '198.51.100.41', stream_id: s1, label: 'Guest-ZZ9YX' }] };   // A left
        await delivery.pollPresence();
        assert.strictEqual(delivery.findGuestByLabel('Guest-ZZ9YX', s1).guest.anonId, anonB, 'by label alone it is B now');
        const s1Bans = (await bansOf(s1)).length;
        const disconnects = disconnected.length;
        // Chat holds a guest out by its address only (OpenVibe.Chat chat-server handleChatMessage: isUserBanned,
        // isIpBanned): A has left, so Live has no address for it, and a row with A's anon id alone would stop no one.
        // Refused, and nothing saved; B's address is never taken for A's.
        r = await call('/api/mod/stream-ban', host1, { stream_id: s1, anon_id: 'Guest-ZZ9YX', message_id: 140 });
        assert.strictEqual(r.status, 409, r.text);
        assert.strictEqual(r.json.error, 'Guest-ZZ9YX is not in this chat now, so a ban would not hold: ban them while they are here');
        assert.ok(!r.text.includes(anonA) && !r.text.includes('198.51.100'), 'the refusal shows neither the anon id nor an address');
        assert.strictEqual((await bansOf(s1)).length, s1Bans, 'no ban row that Chat could not enforce');
        assert.strictEqual(disconnected.length, disconnects, 'B is not disconnected');
        assert.strictEqual((await call('/api/mod/stream-ban', host1, { stream_id: s1, anon_id: anonA })).status, 409, 'nor by its anon id');
        assert.strictEqual((await bansOf(s1)).length, s1Bans);
        // B, still here, is banned by its own address from its own line.
        r = await call('/api/mod/stream-ban', host1, { stream_id: s1, anon_id: 'Guest-ZZ9YX', message_id: 141 });
        assert.strictEqual(r.status, 200, r.text);
        const bansNow = await bansOf(s1);
        assert.deepStrictEqual(bansNow[bansNow.length - 1], { stream_id: s1, anon_id: anonB, ip_address: '198.51.100.41', banned_by: host1 });
        assert.deepStrictEqual(disconnected.pop(), { ip: '198.51.100.41', streamId: s1 });
        audited.pop();
        r = await call('/api/mod/delete-user-messages', host1, { stream_id: s1, anon_id: 'Guest-ZZ9YX', message_id: 140 });
        assert.strictEqual(r.status, 200, r.text);
        assert.deepStrictEqual(moderated.pop(), { action: 'delete-anon-messages', anon_id: anonA, stream_id: s1, deleted_by: host1 }, "A's lines, not B's");
        // The moderator's page: Chat deleted A's lines (140 here), so those come down; B's 141, under the same
        // name, stays up.
        delivery.moderate = async (action, fields) => { moderated.push({ action, ...fields }); return { ids: [140] }; };
        r = await call('/api/mod/delete-user-messages', host1, { stream_id: s1, anon_id: 'Guest-ZZ9YX', message_id: 140 });
        assert.deepStrictEqual(r.json.ids, [140]);
        moderated.pop();
        apiReply = r.json;
        actionCtx.chatStreamId = s1;
        removedIds.length = 0; removedNames.length = 0;
        actionCtx.ctxDeleteAllAnonMessages('Guest-ZZ9YX', String(s1), '140');
        await new Promise(setImmediate);
        assert.deepStrictEqual(removedNames, [], 'the page does not take down every line showing the label');
        assert.deepStrictEqual(JSON.parse(JSON.stringify(removedIds)), [[140]], 'only the lines Chat deleted');
        apiReply = { current_ip: null, count: 0 };
        delivery.moderate = async (action, fields) => { moderated.push({ action, ...fields }); return { ids: [1, 2] }; };
        r = await call(`/api/mod/ip/anon/Guest-ZZ9YX?stream_id=${s1}&message_id=140`, gmod);
        assert.strictEqual(r.status, 200, r.text);
        assert.strictEqual(r.json.anon_id, anonA);
        assert.strictEqual(r.json.current_ip, '198.51.100.40', "Ban from site gets A's last address, not B's");

        // 9. Point 3: staff view stream s2, where another guest holds Guest-7Q4KM too, and act on a line forwarded from
        // s1. Every action goes to s1 with that line, and finds s1's guest, not s2's.
        snapshot = { anons: [...anonsNow, { anon_id: 'anon60', ip: '198.51.100.60', stream_id: s2, label: 'Guest-7Q4KM' }] };
        await delivery.pollPresence();
        actionCtx.chatStreamId = s2;
        clientCalls.length = 0;
        await actionCtx.ctxAdminTools('Guest-7Q4KM', null, 'Guest-7Q4KM', String(s1), '101');
        await actionCtx.ctxGlobalBanAnon('Guest-7Q4KM', String(s1), '101');
        await new Promise(setImmediate);
        assert.deepStrictEqual(clientCalls.map((c) => c.path), [`/mod/ip/anon/Guest-7Q4KM?stream_id=${s1}&message_id=101`, `/mod/ip/anon/Guest-7Q4KM?stream_id=${s1}&message_id=101`]);
        r = await call(`/api${clientCalls[0].path}`, gmod);
        assert.strictEqual(r.status, 200, r.text);
        assert.strictEqual(r.json.current_ip, '203.0.113.9', "the forwarded line's guest, from its own room");
        assert.strictEqual(r.json.anon_id, 'anon9');
        clientCalls.length = 0;
        actionCtx.ctxStreamBan('Guest-7Q4KM', null, 'Guest-7Q4KM', String(s1), '101');
        actionCtx.ctxDeleteAllAnonMessages('Guest-7Q4KM', String(s1), '101');
        assert.deepStrictEqual(clientCalls.map((c) => [c.path, String(c.body.stream_id), c.body.message_id]),
            [['/mod/stream-ban', String(s1), '101'], ['/mod/delete-user-messages', String(s1), '101']], "Ban from stream and Delete all go to the line's room, with the line");
        // A forwarded Global line (no stream room): Admin Tools asks with no room, never the room on screen; Ban from
        // stream refuses.
        clientCalls.length = 0;
        await actionCtx.ctxAdminTools('Guest-PP3QR', null, 'Guest-PP3QR', '', '170');
        actionCtx.ctxStreamBan('Guest-PP3QR', null, 'Guest-PP3QR', '', '170');
        assert.deepStrictEqual(clientCalls.map((c) => c.path), ['/mod/ip/anon/Guest-PP3QR?message_id=170']);
        r = await call(`/api${clientCalls[0].path}`, gmod);
        assert.strictEqual(r.status, 200, r.text);
        assert.strictEqual(r.json.anon_id, 'anon9', "the Global line's author");
        // Delete all on a forwarded Global line keeps the room on screen, as before: anon9's lines in s2, not in every
        // stream. A label on that line is refused by the server (its line is not s2's), never widened.
        clientCalls.length = 0;
        actionCtx.ctxDeleteAllAnonMessages('anon9', '');
        actionCtx.ctxDeleteAllAnonMessages('Guest-PP3QR', '', '170');
        assert.deepStrictEqual(clientCalls.map((c) => [c.path, JSON.parse(JSON.stringify(c.body))]), [   // the page's objects are another realm's
            ['/mod/delete-user-messages', { anon_id: 'anon9', stream_id: String(s2) }],
            ['/mod/delete-user-messages', { anon_id: 'Guest-PP3QR', stream_id: String(s2), message_id: '170' }],
        ]);
        r = await call('/api/mod/delete-user-messages', gmod, clientCalls[0].body);
        assert.strictEqual(r.status, 200, r.text);
        assert.deepStrictEqual(moderated.pop(), { action: 'delete-anon-messages', anon_id: 'anon9', stream_id: s2, deleted_by: gmod }, 'in the room on screen only');
        r = await call('/api/mod/delete-user-messages', gmod, clientCalls[1].body);
        assert.strictEqual(r.status, 409, r.text);
        assert.strictEqual(moderated.length, 0, 'nothing is deleted anywhere');

        // 10. An offline channel's page (no stream, host1's channel) shows Global chat too (_syncGlobalFeed). Delete all
        // by a label on a forwarded Global line, or on the channel's own line, has no stream to keep it in: the page
        // refuses before the confirmation and sends nothing, so the guest's lines in every stream stay up.
        assert.strictEqual(sandbox.window.OpenVibeChat.isGuestLabel('guest-pp3qr'), true);
        assert.strictEqual(sandbox.window.OpenVibeChat.isGuestLabel('anon9'), false, 'an anon id is not a label');
        actionCtx.chatStreamId = null;
        actionCtx.chatChannelUserId = host1;
        clientCalls.length = 0; toasts.length = 0; confirms.length = 0;
        actionCtx.ctxDeleteAllAnonMessages('Guest-PP3QR', '', '170');   // the forwarded Global line
        actionCtx.ctxDeleteAllAnonMessages('Guest-PP3QR', '', '175');   // the channel's own line
        assert.deepStrictEqual(clientCalls, [], 'nothing is sent');
        assert.deepStrictEqual(confirms, [], 'no global confirmation is shown');
        assert.deepStrictEqual(toasts, [["Delete all for Guest-PP3QR cannot be kept to this channel's chat: delete its lines one by one", 'error'],
            ["Delete all for Guest-PP3QR cannot be kept to this channel's chat: delete its lines one by one", 'error']]);
        // An anon id there is as before (Chat's own anon id, the global confirmation), and the page names the channel.
        actionCtx.ctxDeleteAllAnonMessages('anon9', '');
        assert.deepStrictEqual(clientCalls.map((c) => JSON.parse(JSON.stringify(c.body))), [{ anon_id: 'anon9', channel_user_id: String(host1) }]);
        assert.strictEqual(confirms.length, 1);
        // The server refuses it too when the page names the channel it shows: a Global line there is no stream's.
        r = await call('/api/mod/delete-user-messages', gmod, { anon_id: 'Guest-PP3QR', message_id: '170', channel_user_id: String(host1) });
        assert.strictEqual(r.status, 409, r.text);
        assert.strictEqual(r.json.error, "Delete all for Guest-PP3QR cannot be kept to this channel's chat: delete its lines one by one");
        assert.ok(!r.text.includes('anon9'));
        assert.strictEqual(moderated.length, 0, "nothing is deleted in any stream");
        actionCtx.chatChannelUserId = null;
        console.log('guest-label-moderation: ok');
    } finally {
        server.close();
    }
    process.exit(0);   // the database and the Chat client keep handles open
})().catch((e) => { console.error(e); process.exit(1); });
