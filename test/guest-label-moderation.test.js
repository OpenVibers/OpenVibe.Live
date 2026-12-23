'use strict';
// Chat's guest labels (plan 139, CHAT_GUEST_LABELS, off until set): a guest's line says Guest-7Q4KM, the name for one
// room for one day, and carries no anon_id. Before the switch is turned on, Live's moderation has to work from the label:
//   - the chat page and the kiosk give a label line the guest menu (not a profile looked up by that name);
//   - Ban from stream and Delete all messages find the guest by the label in Chat's presence list, in that room only,
//     keep the anon id in the ban row and the audit, and never answer the moderator with the anon id.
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
const anonIpSrc = chatJs.match(/^function anonIpPath\(anonName\) \{[\s\S]*?^\}/m);
assert.ok(anonIpSrc, 'chat.js has anonIpPath');
const anonIpPath = (room, name) => vm.runInNewContext(`${anonIpSrc[0]}; anonIpPath(name)`, { chatStreamId: room, name });
assert.strictEqual(anonIpPath(42, 'Guest-7Q4KM'), '/mod/ip/anon/Guest-7Q4KM?stream_id=42');
assert.strictEqual(anonIpPath(null, 'anon9'), '/mod/ip/anon/anon9');
assert.match(chatJs.match(/^function ctxGlobalBanAnon\(anonName\) \{[\s\S]*?^\}/m)[0], /api\(anonIpPath\(anonName\)\)/, 'Ban from site uses it');
assert.match(chatJs, /data = await api\(anonIpPath\(anonId \|\| username\)\);/, 'Admin Tools uses it');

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
    client.presence = async () => ({ total: 2, streams: {}, slow_mode: {}, users: [], anons: [
        { anon_id: 'anon9', ip: '203.0.113.9', stream_id: s1, label: 'Guest-7Q4KM' },
        { anon_id: 'anon12', ip: '203.0.113.12', stream_id: s2, label: 'Guest-AB12C' },
    ] });
    const delivery = require('../server/chat/chat-delivery');
    const moderated = [], disconnected = [], audited = [];
    delivery.moderate = async (action, fields) => { moderated.push({ action, ...fields }); return { ids: [1, 2] }; };
    delivery.disconnect = async (who) => { disconnected.push(who); };
    delivery.logModeration = async (row) => { audited.push(row); };
    delivery.init();
    for (let i = 0; i < 200 && !delivery.findClientByAnonId('anon9', s1); i++) await new Promise((r) => setTimeout(r, 10));
    delivery.close();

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
        console.log('guest-label-moderation: ok');
    } finally {
        server.close();
    }
    process.exit(0);   // the database and the Chat client keep handles open
})().catch((e) => { console.error(e); process.exit(1); });
