'use strict';
// The WebRTC picture of a stream by its number asks the stream-gate.js question too (the twin of the RTMP picture,
// test/stream-number-gate.test.js). On the real schema and the real viewer socket (/ws/broadcast?streamId=<n>&role=viewer,
// broadcast-server.js handleConnection):
//   - a named unlisted slot's stream joins with its name (&slot=<name>), and for its streamer and staff, never by the
//     number alone (signed out or another account);
//   - a session kept unlisted after its slot was deleted (migration 0079) joins for its streamer and staff only;
//   - a listed stream joins by the number as before; an unlisted slot with no name yet (made so before the save named
//     it) joins for its streamer and staff only, as its number counts up;
//   - an agent stream is still decided by its view ticket alone (a ticket holder is neither streamer nor staff);
//   - the links handed out name the slot: the channel read's stream carries the name the player and the PIP add, and the
//     page's public playback offer (whose viewer address carries only streamId and role) is not made for an unlisted
//     slot's stream, named or not: each stream offered joins by that bare address.
//   node test/stream-number-gate-socket.test.js
const assert = require('assert');
const { EventEmitter } = require('events');
const WebSocket = require('ws');

process.env.NODE_ENV = 'test';
console.warn = () => {};
const quiet = console.log;
console.log = (...a) => { if (!/^\[/.test(String(a[0]))) quiet(...a); };

const db = require('../server/db/database');

function fakeSocket() {
    const ws = new EventEmitter();
    ws.readyState = WebSocket.OPEN;
    ws.bufferedAmount = 0;
    ws.closed = null;
    ws.send = () => {};
    ws.close = (code, reason) => { if (ws.closed) return; ws.closed = { code, reason }; ws.readyState = WebSocket.CLOSED; ws.emit('close'); };
    ws.ping = () => {};
    return ws;
}

(async () => {
    await db.initDb();
    const auth = require('../server/auth/auth');
    // A socket's caller, as the real upgrade finds it from its token: here the token is the account's id.
    auth.authenticateWs = async (token) => (Number(token) > 0 ? await db.getUserById(Number(token)) : null);
    const broadcast = require('../server/streaming/broadcast-server');

    const mk = async (username) => {
        await db.createUser({ username, email: `${username}@x`, password_hash: 'x', display_name: username, stream_key: username.padEnd(32, '0') });
        const id = (await db.getUserByUsername(username)).id; await db.ensureChannel(id); return id;
    };
    const run = Date.now().toString(36).slice(-6);   // the test database may outlive a run: its own names
    const ann = await mk(`wann${run}`), bob = await mk(`wbob${run}`);
    const staff = await mk(`wmod${run}`);
    await db.run("UPDATE users SET role = 'global_mod' WHERE id = ?", [staff]);
    const slot = async (uid, slug, title, { unlisted = false, kind = 'normal' } = {}) => Number((await db.run(
        'INSERT INTO managed_streams (user_id, slug, title, protocol, stream_key, kind, unlisted, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ov_now(), ov_now()) RETURNING id',
        [uid, slug, title, 'webrtc', `${uid}${slug || title}${run}`.padEnd(40, 'w'), kind, unlisted])).lastInsertRowid);
    const live = async (uid, ms, title) => Number((await db.run(`INSERT INTO streams (user_id, channel_id, managed_stream_id, title, protocol, is_live, viewer_count, started_at, media_seen_at, created_at)
        VALUES (?, (SELECT id FROM channels WHERE user_id = ?), ?, ?, 'webrtc', 1, 0, datetime('now', '-5 minutes'), ov_now(), ov_now()) RETURNING id`, [uid, uid, ms, title])).lastInsertRowid);

    // Joins the viewer socket of a stream: 'joins', or the close code it was refused with.
    let ip = 10;
    const join = async (sid, { as = null, q = '' } = {}) => {
        const ws = fakeSocket();
        await broadcast.handleConnection(ws, {
            url: `/ws/broadcast?streamId=${sid}&role=viewer${as ? `&token=${as}` : ''}${q}`,
            headers: {}, socket: { remoteAddress: `203.0.113.${ip++}` },
        });
        if (ws.closed) return ws.closed.code;
        ws.close(1000, 'test done');
        return 'joins';
    };

    const name = `back${run}`;
    const named = await slot(ann, name, 'Back room', { unlisted: true });
    const sid = await live(ann, named, 'Back room stream');
    for (const as of [null, bob]) {
        const who = as ? 'another account' : 'signed out';
        assert.strictEqual(await join(sid, { as }), 4004, `${who}: the number alone does not join a named unlisted slot's stream`);
        assert.strictEqual(await join(sid, { as, q: `&slot=${named}` }), 4004, `${who}: nor with the slot's number`);
        assert.strictEqual(await join(sid, { as, q: `&slot=${encodeURIComponent(name.toUpperCase())}` }), 'joins', `${who}: with its name it joins`);
    }
    assert.strictEqual(await join(sid, { as: ann }), 'joins', 'its streamer joins by the number');
    assert.strictEqual(await join(sid, { as: staff }), 'joins', 'and staff');

    // Listed: the number joins, as before. Unlisted before it had a name: its number counts up, so a stranger does not.
    const openSid = await live(bob, await slot(bob, `open${run}`, 'Open'), 'Open stream');
    assert.strictEqual(await join(openSid), 'joins', 'a listed stream joins by its number');
    const unnamed = await slot(ann, null, 'Old room', { unlisted: true });
    const unnamedSid = await live(ann, unnamed, 'Old room stream');
    for (const as of [null, bob]) {
        assert.strictEqual(await join(unnamedSid, { as }), 4004, `${as ? 'another account' : 'signed out'}: an unlisted slot with no name does not join by its number`);
        assert.strictEqual(await join(unnamedSid, { as, q: `&slot=${unnamed}` }), 4004, 'nor with the slot\'s number');
    }
    assert.strictEqual(await join(unnamedSid, { as: ann }), 'joins', 'its streamer joins it');
    assert.strictEqual(await join(unnamedSid, { as: staff }), 'joins', 'and staff');

    // A session kept unlisted when its slot went.
    const keptSid = await live(ann, null, 'Gone room stream');
    await db.run('UPDATE streams SET kept_unlisted = true WHERE id = ?', [keptSid]);
    for (const as of [null, bob]) {
        assert.strictEqual(await join(keptSid, { as }), 4004, `${as ? 'another account' : 'signed out'}: a kept session joins by no number`);
        assert.strictEqual(await join(keptSid, { as, q: '&slot=null' }), 4004, 'nor by "null"');
    }
    assert.strictEqual(await join(keptSid, { as: ann }), 'joins', 'its streamer joins it');
    assert.strictEqual(await join(keptSid, { as: staff }), 'joins', 'and staff');

    // A public agent stream joins with no ticket, as before: the ticket rule above decides agent streams, not this one.
    const agentMs = await slot(ann, null, 'Agent', { kind: 'agent' });
    await db.run(`INSERT INTO agent_streams (managed_stream_id, task, visibility, mode, state, allow_sites) VALUES (?, '{}'::jsonb, 'public', 'watch', 'live', '[]'::jsonb)`, [agentMs]);
    const agentSid = await live(ann, agentMs, 'Agent stream');
    assert.strictEqual(await join(agentSid), 'joins', 'a public agent stream joins with no ticket');
    const privMs = await slot(ann, null, 'Private agent', { kind: 'agent' });
    await db.run(`INSERT INTO agent_streams (managed_stream_id, task, visibility, mode, state, allow_sites) VALUES (?, '{}'::jsonb, 'private', 'watch', 'live', '[]'::jsonb)`, [privMs]);
    const privSid = await live(ann, privMs, 'Private agent stream');
    assert.strictEqual(await join(privSid), 4003, 'a private agent stream wants its view ticket');

    // A read that fails is not read as "open": the stream's, nor the agent row's (it is read apart, and a failure there
    // came back as "not an agent stream", which let anybody into a private one).
    const realGet = db.getStreamById;
    db.getStreamById = async () => { throw new Error('the database did not answer'); };
    try { assert.strictEqual(await join(openSid), 4004, 'a failed read joins nobody'); } finally { db.getStreamById = realGet; }
    const agents = require('../server/agent-streams/service');
    const realAgent = agents.getByManagedStreamId;
    agents.getByManagedStreamId = async () => { throw new Error('the database did not answer'); };
    try {
        for (const as of [null, bob]) assert.strictEqual(await join(privSid, { as }), 4004, `${as ? 'another account' : 'signed out'}: a private agent stream whose row could not be read joins nobody`);
        assert.strictEqual(await join(privSid, { as: ann }), 'joins', 'but its streamer');
    } finally { agents.getByManagedStreamId = realAgent; }

    // What the player and the PIP join with: the channel read's stream names its slot (stream-player.js, stream-pip.js
    // add &slot= from it), and the public playback offer, whose address carries only streamId and role, is made only for
    // a stream whose number opens it.
    const card = (await db.getChannelLiveStreams(ann, { slot: name })).find((s) => Number(s.id) === sid);
    assert.ok(card && card.unlisted && card.managed_stream_slug === name, 'the stream the page gets carries its slot\'s name');
    const offered = (await db.getPublicLocalPlaybackStreamIds([sid, keptSid, openSid, unnamedSid])).map(Number).sort((a, b) => a - b);
    assert.deepStrictEqual(offered, [openSid], 'no public offer for a stream that opens by name only, or to its streamer only');
    // The offer is anonymous (its address carries streamId and role only): each stream offered joins by that address.
    for (const id of offered) assert.strictEqual(await join(id), 'joins', `stream ${id} is offered and joins by its bare address`);

    quiet('stream-number-gate-socket: the WebRTC picture of a stream by its number asks the same question');
    process.exit(0);
})().catch((err) => { console.error(err); process.exit(1); });
