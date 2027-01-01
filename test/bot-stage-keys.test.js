/**
 * A stage game's keys under the picture (the owner, 12-31): the framed panel says its game takes keys
 * (ov-bot-keys { keys, height }), public/js/bot-embed.js turns that into the strip's height and keeps it per robot.
 * Only from the bound frame, Bot's origin and this robot; a frame that says nothing about height gets 190 px.
 * The page and its look are test/bot-stage-keys-chrome.test.js.
 *
 *   node test/bot-stage-keys.test.js
 */
'use strict';
const assert = require('assert');
const BotEmbed = require('../public/js/bot-embed.js');

const SIM = { enabled: true, robot_id: 'rob_sim123', url: 'https://openvibe.bot/panel/rob_sim123/embed', controls_mode: 'panel' };

function store() {
    const m = new Map();
    return { getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)), removeItem: (k) => m.delete(k), m };
}

(async () => {
    // The height: what the keys need, within reason; a safe default when the frame says none.
    assert.strictEqual(BotEmbed.keysRoom({ keys: true }), 190);
    assert.strictEqual(BotEmbed.KEYS_ROOM, 190);
    assert.strictEqual(BotEmbed.keysRoom({ keys: true, height: 176.4 }), 176);
    assert.strictEqual(BotEmbed.keysRoom({ keys: true, height: 20 }), 120, 'never too low for a 48 px pad');
    assert.strictEqual(BotEmbed.keysRoom({ keys: true, height: 5000 }), 320, 'never the whole screen');
    assert.strictEqual(BotEmbed.keysRoom({ keys: true, height: 'tall' }), 190);
    for (const d of [null, {}, { keys: false, height: 190 }, { keys: 'yes' }, { keys: 1 }]) assert.strictEqual(BotEmbed.keysRoom(d), 0, JSON.stringify(d));

    // Kept per robot, for the next visit; forgotten when the game has none, and after two weeks.
    const ls = store();
    const win = { localStorage: ls };
    assert.strictEqual(BotEmbed.readKeys(win, 'rob_sim123'), 0, 'nothing kept: no strip');
    BotEmbed.writeKeys(win, 'rob_sim123', 190, 1000);
    assert.strictEqual(BotEmbed.readKeys(win, 'rob_sim123', 2000), 190);
    assert.strictEqual(BotEmbed.readKeys(win, 'rob_other', 2000), 0, 'another robot keeps its own');
    assert.strictEqual(BotEmbed.readKeys(win, 'rob_sim123', 1000 + 15 * 24 * 3600 * 1000), 0, 'stale after two weeks');
    BotEmbed.writeKeys(win, 'rob_sim123', 0);
    assert.strictEqual(ls.m.size, 0, 'a game without keys forgets the strip');
    ls.setItem('ov:live:bot-keys:rob_sim123', '{not json');
    assert.strictEqual(BotEmbed.readKeys(win, 'rob_sim123'), 0, 'garbage is no strip');
    ls.setItem('ov:live:bot-keys:rob_sim123', JSON.stringify({ h: 9999, at: Date.now() }));
    assert.strictEqual(BotEmbed.readKeys(win, 'rob_sim123'), 320, 'a kept height is held to the same bounds');
    assert.strictEqual(BotEmbed.readKeys({ get localStorage() { throw new Error('blocked'); } }, 'rob_sim123'), 0, 'storage off: no strip');
    assert.doesNotThrow(() => BotEmbed.writeKeys({ get localStorage() { throw new Error('blocked'); } }, 'rob_sim123', 190));

    // listen(): only the bound frame, from Bot's origin, for this robot.
    const listeners = new Set();
    const lwin = { addEventListener: (t, f) => { if (t === 'message') listeners.add(f); }, removeEventListener: (t, f) => listeners.delete(f) };
    const panel = { postMessage: () => {} };
    const other = { postMessage: () => {} };
    const frame = { contentWindow: panel, style: {}, closest: () => null };
    const told = [];
    const stop = BotEmbed.listen({ frame, botEmbed: SIM, win: lwin, requestTicket: async () => ({}), onKeys: (px) => told.push(px) });
    const send = async (data, origin = 'https://openvibe.bot', source = panel) => { await Promise.all([...listeners].map((f) => f({ data, origin, source }))); };
    await send({ type: 'ov-bot-keys', robot_id: 'rob_sim123', keys: true }, 'https://evil.example');
    await send({ type: 'ov-bot-keys', robot_id: 'rob_sim123', keys: true }, 'https://openvibe.bot', other);
    await send({ type: 'ov-bot-keys', robot_id: 'rob_other', keys: true });
    await send({ type: 'ov-bot-keys', keys: true });
    assert.deepStrictEqual(told, [], 'another origin, another frame, another robot or no robot: ignored');
    await send({ type: 'ov-bot-keys', robot_id: 'rob_sim123', keys: true });
    await send({ type: 'ov-bot-keys', robot_id: 'rob_sim123', keys: true, height: 176 });
    await send({ type: 'ov-bot-keys', robot_id: 'rob_sim123', keys: false });
    assert.deepStrictEqual(told, [190, 176, 0]);
    stop();
    assert.strictEqual(listeners.size, 0, 'stop() lets go of the page');
    // Without onKeys the message is harmless.
    const stop2 = BotEmbed.listen({ frame, botEmbed: SIM, win: lwin, requestTicket: async () => ({}) });
    await send({ type: 'ov-bot-keys', robot_id: 'rob_sim123', keys: true });
    stop2();
    console.log('bot-stage-keys: height, memory and origin checks pass');
})().catch((e) => { console.error(e); process.exit(1); });
