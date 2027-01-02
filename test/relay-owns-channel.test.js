'use strict';
// A log code typed in a relayed room says whether its sender owns the room (owns_channel: true, else no field at all),
// on both ways a relayed line goes to Chat: the public log (relay-log) and the room (/messages). Twitch, Kick and
// YouTube say it in the message itself. Chat refuses fields it does not know: then the line is sent once more without it and still arrives once.
process.env.NODE_ENV = 'test';   // run alone too, nothing here may reach an outside platform
const assert = require('node:assert/strict');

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
const relay = require('../server/integrations/chat-relay-service');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(fn, what) {
    for (let i = 0; i < 200; i++) { const v = fn(); if (v) return v; await sleep(10); }
    throw new Error(`timed out waiting for ${what}`);
}
const logs = () => [...stored.moderation.values()].filter((b) => b.action === 'relay-log');
const lines = () => [...stored.messages.values()];
const attempts = (family, pred) => posts.filter((p) => p.family === family && pred(p.body));
function reset() { posts.length = 0; stored.messages.clear(); stored.moderation.clear(); delivery._ownsRest.clear(); }

const CODE = 'here is my code ov-claim-ab2z';

let finished = false;
process.on('beforeExit', () => { if (!finished) { console.log = quietLog; console.error('relay-owns-channel: stopped before its last check'); process.exit(1); } });

(async () => {
    // ── 1. The code ───────────────────────────────────────────────────────────────────────────────────────────────
    assert.equal(owner.hasCode('OV-ROOM-K7QX please'), true);
    assert.equal(owner.hasCode('ov-claim-ab1z'), false, '1 is not a code letter');
    assert.equal(owner.hasCode('xov-claim-abcd'), false);
    assert.equal(owner.hasCode('hello'), false);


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

    // ── 4. Both ways carry the field from the relay ──────────────────────────────────────────────────────────────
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
