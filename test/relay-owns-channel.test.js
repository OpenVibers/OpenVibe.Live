'use strict';
// A log code typed in a relayed room says whether its sender owns the room (owns_channel: true, else no field at all),
// on both ways a relayed line goes to Chat: the public log (relay-log) and the room (/messages). RobotStreamer's answer
// comes from the robot's page data (a fake here: nothing goes to robotstreamer.com), Twitch/Kick/YouTube from the
// message. Chat refuses fields it does not know: then the line is sent once more without it and still arrives once.
process.env.NODE_ENV = 'test';   // run alone too, nothing here may reach an outside platform
const assert = require('node:assert/strict');
const { WebSocketServer } = require('ws');

const quietLog = console.log;
console.log = () => {};
console.warn = () => {};

// ── A fake Chat ingress: its field lists, as Chat checks them; `takes` adds owns_channel to both ─────────────────────
const client = require('../server/chat/chat-client');
const MESSAGE_FIELDS = ['key', 'stream_id', 'channel_user_id', 'user_id', 'anon_id', 'username', 'message', 'message_type', 'is_global', 'reply_to_id', 'source_platform', 'auto_delete_at', 'metadata', 'mirror', 'dm', 'tts', 'frame', 'first_chat_key'];
const LOG_FIELDS = ['key', 'action', 'platform', 'channel', 'channel_name', 'username', 'message', 'avatar_url', 'sent_at', 'stream_id', 'hidden'];
let takes = false;
const posts = [];
const stored = { messages: new Map(), moderation: new Map() };
let nextId = 100;
function chat(family, body) {
    posts.push({ family, body: JSON.parse(JSON.stringify(body)) });
    const allowed = family === 'messages' ? MESSAGE_FIELDS : body.action === 'relay-log' ? LOG_FIELDS : null;
    if (allowed && Object.keys(body).some((k) => !allowed.includes(k) && !(takes && k === 'owns_channel'))) {
        return { ok: false, status: 400, data: { ok: false, error: 'Invalid fields' }, terminal: true };
    }
    const key = body.key || Symbol('no key');
    if (!stored[family].has(key)) stored[family].set(key, { ...body, id: nextId++ });
    return { ok: true, status: 200, data: { ok: true, id: stored[family].get(key).id } };
}
client.messageOutcome = async (b) => chat('messages', b);
client.message = async (b) => { const r = chat('messages', b); return r.ok ? r.data : null; };
client.moderationOutcome = async (b) => chat('moderation', b);
client.moderation = async (b) => { const r = chat('moderation', b); return r.ok ? r.data : null; };
client.event = async () => ({ ok: true });
client.invalidate = async () => ({ ok: true });

const delivery = require('../server/chat/chat-delivery');
const { logRelay } = require('../server/chat/relay-log');
const owner = require('../server/integrations/room-owner');
const rsLog = require('../server/integrations/rs-chat-log');
const rs = require('../server/integrations/robotstreamer-service');
const relay = require('../server/integrations/chat-relay-service');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(fn, what) {
    for (let i = 0; i < 200; i++) { const v = fn(); if (v) return v; await sleep(10); }
    throw new Error(`timed out waiting for ${what}`);
}
const logs = () => [...stored.moderation.values()].filter((b) => b.action === 'relay-log');
const lines = () => [...stored.messages.values()];
const attempts = (family, pred) => posts.filter((p) => p.family === family && pred(p.body));
function reset() { posts.length = 0; stored.messages.clear(); stored.moderation.clear(); delivery._ownsRest.clear(); owner._reset(); }

// A fake robot_page_load: the robot's page data names its owner.
let loads = 0;
const page = (robotId, ownerId, ownerName) => ({ status: 'ok', title_data: { robot_id: Number(robotId), owner_id: ownerId, owner_name: ownerName, robot_name: 'A robot' } });
const loader = (answer) => async (token, robotId) => { loads++; return answer(robotId); };
const CODE = 'here is my code ov-claim-ab2z';

let finished = false;
process.on('beforeExit', () => { if (!finished) { console.log = quietLog; console.error('relay-owns-channel: stopped before its last check'); process.exit(1); } });

(async () => {
    // ── 1. The code, and RobotStreamer's owner from the robot's page data ────────────────────────────────────────────
    assert.equal(owner.hasCode('OV-ROOM-K7QX please'), true);
    assert.equal(owner.hasCode('ov-claim-ab1z'), false, '1 is not a code letter');
    assert.equal(owner.hasCode('xov-claim-abcd'), false);
    assert.equal(owner.hasCode('hello'), false);

    reset(); loads = 0;
    const load = loader((id) => page(id, '42', 'robot-owner'));
    const ask = (o) => owner.rsOwnsRoom({ robotId: '100', text: CODE, token: 't', load, ...o });
    assert.equal(await ask({ senderName: 'Robot-Owner' }), true, 'the owner, by name folded in case');
    assert.equal(await ask({ senderName: 'robot-owner ' }), null, 'a look-alike name (a trailing space)');
    assert.equal(await ask({ senderName: 'rоbot-owner' }), null, 'a look-alike name (a Cyrillic о)');
    assert.equal(await ask({ senderName: 'robot_owner' }), null);
    assert.equal(await ask({ senderName: 'someone-else' }), null, 'not the owner: no answer, never false');
    assert.equal(await ask({ senderId: '42', senderName: 'renamed' }), true, 'the account id, when the frame carries one');
    assert.equal(await ask({ senderId: '43', senderName: 'robot-owner' }), null, 'another account id with the owner’s name');
    assert.equal(loads, 1, 'one page load for one robot, kept five minutes');
    assert.equal(await owner.rsOwnsRoom({ robotId: '100', text: 'no code here', senderName: 'robot-owner', load }), null);
    assert.equal(loads, 1, 'a line without a code is not looked at');

    reset(); loads = 0;
    const other = loader(() => page('999', '42', 'robot-owner'));
    assert.equal(await owner.rsOwnsRoom({ robotId: '100', text: CODE, senderName: 'robot-owner', load: other }), null, 'another robot’s page data');
    assert.equal(await owner.rsOwnsRoom({ robotId: '100', text: CODE, senderName: 'robot-owner', load }), true, 'that answer was not kept');
    assert.equal(loads, 2);
    reset();
    const unnamed = loader(() => ({ status: 'ok', title_data: { owner_id: '42', owner_name: 'robot-owner' } }));
    assert.equal(await owner.rsOwnsRoom({ robotId: '100', text: CODE, senderName: 'robot-owner', load: unnamed }), null, 'page data that names no robot');
    reset();
    // An offline room, as RobotStreamer answered for one on 12-31: title_data names the robot and its owner, `robots` lists
    // only the owners on air at that moment, this robot not among them.
    const offline = loader((id) => ({ status: true, title_data: { owner_id: '42', owner_name: 'robot-owner', robot_id: id, robot_name: 'A robot' }, robots: [{ robots: [{ robot_id: '7' }] }] }));
    assert.equal(await owner.rsOwnsRoom({ robotId: '100', text: CODE, senderName: 'Robot-Owner', load: offline }), true, 'the owner of a room that is offline');
    reset();
    assert.equal(await owner.rsOwnsRoom({ robotId: '100', text: CODE, senderName: 'somebody', load: offline }), null, 'somebody else in it');
    reset();
    assert.equal(await owner.rsOwnsRoom({ robotId: '100', text: CODE, senderName: 'robot-owner', load: async () => { throw new Error('down'); } }), null, 'an error');

    // single flight, five minutes, ten an hour per robot
    reset(); loads = 0;
    const slow = async (t, id) => { loads++; await sleep(20); return page(id, '42', 'robot-owner'); };
    const both = await Promise.all([1, 2, 3].map(() => owner.rsOwnsRoom({ robotId: '100', text: CODE, senderName: 'robot-owner', load: slow })));
    assert.deepEqual(both, [true, true, true]);
    assert.equal(loads, 1, 'one call at a time per robot');
    const realNow = Date.now;
    let shift = 0;
    Date.now = () => realNow() + shift;
    try {
        for (let i = 1; i <= 11; i++) { shift = i * 5 * 60 * 1000 + 1000; await owner.rsOwnsRoom({ robotId: '100', text: CODE, senderName: 'robot-owner', load: slow }); }
        assert.equal(loads, 10, 'at most ten calls an hour per robot');
    } finally { Date.now = realNow; }

    // timeout: the line waits at most the deadline, and the call is told to stop
    reset();
    owner._setWaitMs(40);
    let signal = null;
    const hang = (t, id, o) => { signal = o.signal; return new Promise(() => {}); };
    const t0 = realNow();
    // room-owner's own timers are unref'd (a server has other handles); without one held here the event loop emptied
    // at this await and node exited 0 with everything below unrun.
    const alive = setInterval(() => {}, 1000);
    try {
        assert.equal(await owner.rsOwnsRoom({ robotId: '100', text: CODE, senderName: 'robot-owner', load: hang }), null, 'a timeout');
        assert.ok(realNow() - t0 < 1000, 'the wait is bounded');
        await waitFor(() => signal && signal.aborted, 'the page call to be aborted');
    } finally { clearInterval(alive); }
    owner._reset();

    // ── 2. Twitch, Kick and YouTube: what the message itself says ────────────────────────────────────────────────────
    assert.equal(owner.relayOwnsRoom('twitch', 'SomeChannel', { badge: true, login: 'x' }, CODE), true, 'Twitch’s broadcaster badge');
    assert.equal(owner.relayOwnsRoom('twitch', 'SomeChannel', { badge: false, login: 'somechannel' }, CODE), true, 'login = channel, case folded');
    assert.equal(owner.relayOwnsRoom('twitch', 'somechannel', { badge: false, login: 'somechannel_' }, CODE), null, 'a look-alike login');
    assert.equal(owner.relayOwnsRoom('kick', 'some-channel', { badge: false, login: 'some-channel' }, CODE), true);
    assert.equal(owner.relayOwnsRoom('kick', 'some-channel', { badge: false, login: null }, CODE), null, 'no login: a display name never counts');
    assert.equal(owner.relayOwnsRoom('youtube', 'Some Channel', { badge: true }, CODE), true, 'YouTube’s owner badge');
    assert.equal(owner.relayOwnsRoom('youtube', 'Some Channel', { badge: false, login: 'Some Channel' }, CODE), null, 'YouTube: the badge only');
    assert.equal(owner.relayOwnsRoom('twitch', 'somechannel', { badge: true, login: 'somechannel' }, 'no code'), null, 'no code, no answer');

    // ── 3. Chat refuses the field: the line is sent again without it, arrives once, and the field rests ten minutes ──
    reset(); takes = false;
    logRelay({ platform: 'twitch', channel: 'somechannel', username: 'somechannel', message: CODE, ownsChannel: true });
    await waitFor(() => logs().length === 1, 'the refused log line to arrive');
    assert.equal(attempts('moderation', (b) => b.action === 'relay-log').length, 2, 'once with the field, once without');
    assert.equal(logs()[0].owns_channel, undefined);
    assert.equal(logs()[0].message, CODE);
    const sentAgain = attempts('moderation', (b) => b.action === 'relay-log');
    assert.equal(sentAgain[0].body.key, sentAgain[1].body.key, 'the same key both times');
    const id = await delivery.message({ stream_id: 5, username: '[Twitch] somechannel', message: CODE, source_platform: 'twitch', owns_channel: true });
    assert.equal(id, lines()[0].id, 'the room line is answered with its id');
    assert.equal(lines().length, 1);
    // The field rests per kind of call (Chat may take it on one endpoint first): the room line is tried with it once.
    assert.equal(attempts('messages', () => true).length, 2, 'the room line: once with the field, once without');
    assert.equal(lines()[0].owns_channel, undefined);
    await delivery.message({ stream_id: 5, username: '[Twitch] somechannel', message: CODE, source_platform: 'twitch', owns_channel: true });
    assert.equal(lines().length, 2);
    assert.equal(attempts('messages', () => true).length, 3, 'then the field rests for room lines too: one send, without it');
    assert.equal(attempts('messages', (b) => 'owns_channel' in b).length, 1);
    logRelay({ platform: 'twitch', channel: 'somechannel', username: 'somechannel', message: CODE, ownsChannel: true });
    await waitFor(() => logs().length === 2, 'the next log line');
    assert.equal(attempts('moderation', (b) => b.action === 'relay-log').length, 3, 'resting: the next log line goes once, without the field');
    takes = true;
    const realNow2 = Date.now;
    Date.now = () => realNow2() + 10 * 60 * 1000 + 1000;
    try {
        logRelay({ platform: 'twitch', channel: 'somechannel', username: 'somechannel', message: CODE, ownsChannel: true });
        await waitFor(() => logs().length === 3, 'a log line ten minutes later');
    } finally { Date.now = realNow2; }
    assert.equal(logs()[2].owns_channel, true, 'ten minutes later the field is tried again, and Chat takes it now');

    // ── 4. Both ways carry the field: the RobotStreamer log listener, the RobotStreamer bridge and the relay ─────────
    reset(); takes = true; loads = 0;
    rs.robotPageLoad = loader((robotId) => page(robotId, '42', 'robot-owner'));
    const before = posts.length;
    rsLog._frame(Buffer.from(JSON.stringify({ message: 'just chatting', username: 'robot-owner', robot_id: 100 })));
    assert.equal(posts.length, before + 1, 'a line without a code is logged at once');
    assert.equal(loads, 0, 'and never looked up');
    rsLog._frame(Buffer.from(JSON.stringify({ message: CODE, username: 'Robot-Owner', robot_id: 100 })));
    rsLog._frame(Buffer.from(JSON.stringify({ message: 'ov-room-k7qx', username: 'robot-owner2', robot_id: 100 })));
    await waitFor(() => logs().length === 3, 'the listener’s three log lines');
    assert.equal(logs().find((b) => b.message === CODE).owns_channel, true, 'the owner’s code');
    assert.equal(logs().find((b) => b.message === 'ov-room-k7qx').owns_channel, undefined, 'not the owner');
    assert.equal(logs().find((b) => b.message === 'just chatting').owns_channel, undefined);

    reset(); loads = 0; takes = false;
    const wss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
    await new Promise((r) => wss.on('listening', r));
    const integration = { enabled: 1, token: 'rs-token', robot_id: '100', owner_id: '42', mirror_chat: 1, chat_url: `ws://127.0.0.1:${wss.address().port}` };
    rs.getIntegrationForStream = async () => integration;
    wss.on('connection', (ws) => ws.on('message', () => {
        ws.send(JSON.stringify({ robot_id: '100', username: 'robot-owner', message: CODE }));
        ws.send(JSON.stringify({ robot_id: '100', username: 'a-viewer', message: 'my code ov-room-k7qx' }));
        ws.send(JSON.stringify({ robot_id: '100', username: 'a-viewer', message: 'beep boop' }));
    }));
    await rs.startForStream({ id: 9101, user_id: 9102, protocol: 'rtmp' });
    await waitFor(() => lines().length === 3 && logs().length === 3, 'the bridge’s three lines, both ways');
    const ownerLine = lines().find((b) => b.message === CODE);
    assert.equal(ownerLine.username, '[RS] robot-owner');
    assert.equal(ownerLine.owns_channel, undefined, 'Chat refused the field: the room line came without it');
    assert.equal(lines().filter((b) => b.message === CODE).length, 1, 'and arrived once');
    assert.equal(attempts('messages', (b) => b.message === CODE).length, 2);
    rs.stopChatBridge(9101);

    reset(); loads = 0; takes = true;
    await rs.startForStream({ id: 9101, user_id: 9102, protocol: 'rtmp' });
    await waitFor(() => lines().length === 3 && logs().length === 3, 'the bridge’s lines again, Chat taking the field');
    assert.equal(lines().find((b) => b.message === CODE).owns_channel, true, 'the room line carries it');
    assert.equal(logs().find((b) => b.message === CODE).owns_channel, true, 'the log line carries it');
    assert.equal(lines().find((b) => b.message === 'my code ov-room-k7qx').owns_channel, undefined, 'not the owner');
    assert.equal(lines().find((b) => b.message === 'beep boop').owns_channel, undefined);
    assert.equal(loads, 1, 'one page load for the robot');
    rs.stopChatBridge(9101);
    wss.close();

    reset(); takes = true;
    const bridge = { platform: 'twitch', streamId: 9103, channelName: 'somechannel' };
    await relay._broadcastMessage(bridge, 'SomeChannel', CODE, { owner: { badge: false, login: 'somechannel' } });
    await relay._broadcastMessage(bridge, 'somechannel', 'ov-room-k7qx', { owner: { badge: false, login: 'a_viewer' } });
    await waitFor(() => lines().length === 2 && logs().length === 2, 'the relay’s lines, both ways');
    assert.equal(lines().find((b) => b.message === CODE).owns_channel, true);
    assert.equal(logs().find((b) => b.message === CODE).owns_channel, true);
    assert.equal(lines().find((b) => b.message === 'ov-room-k7qx').owns_channel, undefined, 'a display name like the channel’s never counts');
    assert.equal(logs().find((b) => b.message === 'ov-room-k7qx').owns_channel, undefined);
    assert.equal(posts.some((p) => p.body.owns_channel === false), false, 'never false');

    // ── 5. What each platform's frame says: Twitch's IRC tags and login, Kick's badges and slug, YouTube's owner badge ──
    // A second copy of the relay with a fake socket, so nothing connects to Twitch or Kick.
    const { EventEmitter } = require('events');
    class FakeSocket extends EventEmitter { constructor() { super(); FakeSocket.last = this; } send() {} close() {} }
    const wsPath = require.resolve('ws');
    const relayPath = require.resolve('../server/integrations/chat-relay-service');
    const realWs = require.cache[wsPath];
    const realRelay = require.cache[relayPath];
    require.cache[wsPath] = { id: wsPath, filename: wsPath, loaded: true, exports: FakeSocket };
    delete require.cache[relayPath];
    const parse = require('../server/integrations/chat-relay-service');
    require.cache[wsPath] = realWs;
    require.cache[relayPath] = realRelay;
    assert.notEqual(parse, relay, 'a separate copy of the relay');
    const heard = [];
    parse._broadcastMessage = async (b, name, text, extras) => { heard.push({ name, owns: owner.relayOwnsRoom(b.platform, b.channelName, extras && extras.owner, text) }); };
    const tw = { platform: 'twitch', streamId: 1, channelName: 'somechannel', stopped: false };
    parse._connectTwitch(tw);
    const irc = (tags, login) => FakeSocket.last.emit('message', Buffer.from(`@${tags} :${login}!${login}@${login}.tmi.twitch.tv PRIVMSG #somechannel :${CODE}\r\n`));
    irc('badge-info=;badges=broadcaster/1,premium/1;display-name=Some_Name', 'somechannel');
    irc('badge-info=;badges=;display-name=x', 'somechannel');
    irc('badge-info=subscriber/3;badges=subscriber/3;display-name=somechannel', 'a_viewer');
    irc('badges=vip/1;source-badges=broadcaster/1;source-room-id=2;display-name=Other', 'otherchannel');
    assert.deepEqual(heard.splice(0).map((h) => h.owns), [true, true, null, null], 'Twitch: badge, login; never a display name or another room’s badge');
    parse._kickPusherConfig = async () => ({ cluster: 'us2', key: 'k' });
    await parse._connectKick({ platform: 'kick', streamId: 2, channelName: 'some-channel', chatroomId: 5, stopped: false });
    const kick = (sender) => FakeSocket.last.emit('message', Buffer.from(JSON.stringify({ event: 'App\\Events\\ChatMessageEvent', data: JSON.stringify({ content: CODE, sender }) })));
    kick({ username: 'Some_Channel', slug: 'x-1', identity: { badges: [{ type: 'broadcaster', text: 'Broadcaster' }] } });
    kick({ username: 'Other', slug: 'some-channel', identity: { badges: [] } });
    kick({ username: 'some-channel', slug: 'a-viewer', identity: { badges: [{ type: 'moderator' }] } });
    kick({ username: 'y', slug: 'y', identity: null });
    await new Promise((r) => setImmediate(r));
    assert.deepEqual(heard.splice(0).map((h) => h.owns), [true, true, null, null], 'Kick: badge, slug; never the shown name');
    const yt = { platform: 'youtube', streamId: 3, channelName: 'Some Channel', stopped: false };
    const said = (name, badges) => ({ addChatItemAction: { item: { liveChatTextMessageRenderer: { authorName: { simpleText: name }, message: { runs: [{ text: CODE }] }, authorBadges: badges } } } });
    parse._httpPost = async () => JSON.stringify({ continuationContents: { liveChatContinuation: { actions: [
        said('Some Channel', [{ liveChatAuthorBadgeRenderer: { icon: { iconType: 'OWNER' } } }]),
        said('Some Channel', [{ liveChatAuthorBadgeRenderer: { icon: { iconType: 'MODERATOR' } } }]),
        said('Some Channel'),
    ] } } });
    const ytHeard = parse._broadcastMessage;
    parse._broadcastMessage = async (...a) => { await ytHeard(...a); if (heard.length === 3) yt.stopped = true; };
    await parse._pollYouTubeChat(yt, 'continuation');
    assert.deepEqual(heard.splice(0).map((h) => h.owns), [true, null, null], 'YouTube: the owner badge only');

    finished = true;
    console.log = quietLog;
    console.log('relay-owns-channel: a log code from the room’s owner carries owns_channel both ways; anything else leaves it out; a refusal still delivers the line once');
    process.exit(0);
})().catch((err) => { console.log = quietLog; console.error(err); process.exit(1); });
