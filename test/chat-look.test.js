/**
 * Chat's camera words (plan 177, server/bot/chat-look.js): each word points the head at one fixed spot on any head,
 * the right way round, centre comes back to straight ahead, and a look is never a short pulse or a drive.
 * A fake Bot answers like OpenVibe.Bot's gate: a name the robot does not have is bot.unknown_actuator.
 *
 *   node test/chat-look.test.js
 */
'use strict';
const assert = require('assert');
const { wordOf, look } = require('../server/bot/chat-look');

class BotRefusal extends Error {
    constructor(code, reason) { super(reason || code); this.code = code; }
}

// A robot with these actuator names; `refuse(name, n)` may refuse its n-th command with another code.
function fakeBot(names, refuse = () => null) {
    const sent = [];
    return {
        sent,
        BotRefusal,
        async command(robotId, subject, body) {
            sent.push({ robotId, subject, ...body });
            const code = refuse(body.value.name, sent.length);
            if (code) throw new BotRefusal(code, code === 'bot.cooldown' ? 'wait 300 ms between actuator commands' : code);
            if (body.kind !== 'actuator') throw new BotRefusal('bot.command_not_allowed');
            if (!names.includes(body.value.name)) throw new BotRefusal('bot.unknown_actuator', `this robot has no actuator ${body.value.name}`);
            return { result: 'ack' };
        },
    };
}
const moves = (bot) => bot.sent.map((c) => [c.kind, c.value.name, c.value.value, 'ms' in c]);

(async () => {
    // The words Chat sends: its own !headup/!headdown, and a !word that is not a sound as button:<word>.
    assert.strictEqual(wordOf('head_up'), 'up');
    assert.strictEqual(wordOf('head_down'), 'down');
    assert.strictEqual(wordOf('button:lookleft'), 'left');
    assert.strictEqual(wordOf('button:lookright'), 'right');
    assert.strictEqual(wordOf('button:lookcenter'), 'center');
    assert.strictEqual(wordOf('button:lookcentre'), 'center');
    assert.strictEqual(wordOf('button:headcenter'), 'center');
    assert.strictEqual(wordOf('button:head_up'), null, 'a robot\'s own button named head_up stays its button');
    for (const other of ['forward', 'turn_left', 'button:ir_light', 'say:look up', '', null]) assert.strictEqual(wordOf(other), null, String(other));

    // A head that only nods (Cozmo, LOOI): up is + and down is -, centre is 0; each a place, with no 600 ms pulse.
    {
        const bot = fakeBot(['head', 'lift']);
        assert.deepStrictEqual(await look(bot, 'rob_1', 'usr_1', 'up'), { result: 'ack' });
        await look(bot, 'rob_1', 'usr_1', 'down');
        await look(bot, 'rob_1', 'usr_1', 'center');
        assert.deepStrictEqual(moves(bot), [['actuator', 'head', 1, false], ['actuator', 'head', -1, false], ['actuator', 'head', 0, false]]);
        assert.ok(bot.sent.every((c) => c.robotId === 'rob_1' && c.subject === 'usr_1' && /^chat-/.test(c.id)), 'as the viewer, each with its own id');
        assert.strictEqual(new Set(bot.sent.map((c) => c.id)).size, 3);
        await assert.rejects(look(bot, 'rob_1', 'usr_1', 'left'), (e) => e.code === 'bot.unknown_actuator', 'a nodding head does not pan');
    }

    // A pan-tilt head (the owner's Adeept): !headup tilts (it used to be refused there), right pans +, left pans -,
    // and centre brings both back.
    {
        const bot = fakeBot(['pan', 'tilt', 'buzzer']);
        await look(bot, 'rob_2', 'usr_1', 'up');
        await look(bot, 'rob_2', 'usr_1', 'right');
        await look(bot, 'rob_2', 'usr_1', 'left');
        await look(bot, 'rob_2', 'usr_1', 'center');
        assert.deepStrictEqual(moves(bot), [
            ['actuator', 'head', 1, false], ['actuator', 'tilt', 1, false],
            ['actuator', 'pan', 1, false],
            ['actuator', 'pan', -1, false],
            ['actuator', 'head', 0, false], ['actuator', 'pan', 0, false], ['actuator', 'tilt', 0, false]]);
        assert.ok(bot.sent.every((c) => !('throttle' in c.value) && !('steer' in c.value)), 'a look never carries a drive');
    }

    // Centre on a pan-tilt head meets Bot's cooldown between head commands: the tilt goes again after the wait Bot names.
    {
        const waits = [];
        const bot = fakeBot(['pan', 'tilt'], (name, n) => (name === 'tilt' && n === 3 ? 'bot.cooldown' : null));
        await look(bot, 'rob_3', 'usr_1', 'center', { wait: (fn, ms) => { waits.push(ms); fn(); return null; } });
        await new Promise((r) => setImmediate(r));
        assert.deepStrictEqual(waits, [350]);
        assert.deepStrictEqual(moves(bot).slice(-2), [['actuator', 'tilt', 0, false], ['actuator', 'tilt', 0, false]]);
    }

    // Permission is Bot's: a refusal that is not about the head's names stands, and nothing more is tried.
    {
        const bot = fakeBot(['pan', 'tilt'], () => 'bot.not_your_turn');
        await assert.rejects(look(bot, 'rob_4', 'usr_1', 'up'), (e) => e.code === 'bot.not_your_turn');
        assert.strictEqual(bot.sent.length, 1);
    }

    // A robot with no head commands at all (buttons only): Bot's bot.command_not_allowed comes back for the route to
    // press the button of the same name.
    {
        const bot = { BotRefusal, sent: [], async command() { throw new BotRefusal('bot.command_not_allowed'); } };
        await assert.rejects(look(bot, 'rob_5', 'usr_1', 'center'), (e) => e.code === 'bot.command_not_allowed');
    }

    console.log('chat-look: ok');
})().catch((err) => { console.error(err); process.exit(1); });
