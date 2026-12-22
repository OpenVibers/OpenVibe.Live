/**
 * Chat's camera words (plan 177, server/bot/chat-look.js): each word points the head at one fixed spot on any head,
 * the right way round, centre comes back to straight ahead, and a look is never a short pulse or a drive.
 * A fake Bot answers like OpenVibe.Bot's gate: a name the robot does not have is bot.unknown_actuator.
 *
 *   node test/chat-look.test.js
 */
'use strict';
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const chatLook = require('../server/bot/chat-look');
const { wordOf, look } = chatLook;

class BotRefusal extends Error {
    constructor(code, reason) { super(reason || code); this.code = code; }
}

// A robot with these actuator names; `refuse(name, n)` may refuse its n-th command with another code, or answer it
// with another result ({ result: 'nack' }).
function fakeBot(names, refuse = () => null) {
    const sent = [];
    return {
        sent,
        BotRefusal,
        async command(robotId, subject, body) {
            sent.push({ robotId, subject, ...body });
            const code = refuse(body.value.name, sent.length);
            if (code && typeof code === 'object') return code;
            if (code) throw new BotRefusal(code, code === 'bot.cooldown' ? `wait ${body.value.name === 'slow' ? 5000 : 300} ms between actuator commands` : code);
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

    // Centre on a pan-tilt head meets Bot's cooldown between head commands: the tilt goes again after the wait Bot names,
    // inside the same look, and the look's answer is the retry's own.
    {
        const waits = [];
        const bot = fakeBot(['pan', 'tilt'], (name, n) => (name === 'tilt' && n === 3 ? 'bot.cooldown' : null));
        let settled = false;
        const out = await look(bot, 'rob_3', 'usr_1', 'center', { wait: async (ms) => { waits.push(ms); assert.strictEqual(settled, false); } });
        settled = true;
        assert.deepStrictEqual(out, { result: 'ack' });
        assert.deepStrictEqual(waits, [350]);
        assert.deepStrictEqual(moves(bot).slice(-2), [['actuator', 'tilt', 0, false], ['actuator', 'tilt', 0, false]]);
    }

    // Review of 7e651443: a partial look is not a success. Centre's pan going and its tilt refused (a policy refusal
    // such as sole control) is the tilt's refusal, as Bot gave it; a tilt Bot nacks is the nack.
    {
        const bot = fakeBot(['pan', 'tilt'], (name) => (name === 'tilt' ? 'bot.sole_control' : null));
        await assert.rejects(look(bot, 'rob_6', 'usr_1', 'center'), (e) => e instanceof BotRefusal && e.code === 'bot.sole_control');
        assert.deepStrictEqual(moves(bot), [['actuator', 'head', 0, false], ['actuator', 'pan', 0, false], ['actuator', 'tilt', 0, false]]);
        const nack = fakeBot(['pan', 'tilt'], (name) => (name === 'tilt' ? { result: 'nack', code: 'bot.device_error' } : null));
        assert.deepStrictEqual(await look(nack, 'rob_6', 'usr_1', 'center'), { result: 'nack', code: 'bot.device_error' });
        const pan = fakeBot(['pan', 'tilt'], (name) => (name === 'pan' ? { result: 'expired' } : null));
        assert.deepStrictEqual(await look(pan, 'rob_6', 'usr_1', 'center'), { result: 'expired' });
        assert.deepStrictEqual(moves(pan).map((m) => m[1]), ['head', 'pan'], 'nothing more after a command the robot did not confirm');
    }

    // The tilt's retry refused again is the look's refusal; a wait longer than MAX_WAIT_MS is the cooldown, not a retry.
    {
        const bot = fakeBot(['pan', 'tilt'], (name) => (name === 'tilt' ? 'bot.cooldown' : null));
        await assert.rejects(look(bot, 'rob_7', 'usr_1', 'center', { wait: async () => {} }), (e) => e.code === 'bot.cooldown');
        assert.strictEqual(bot.sent.filter((c) => c.value.name === 'tilt').length, 2, 'one retry, no more');
        const slow = fakeBot(['pan', 'slow'], (name) => (name === 'slow' ? 'bot.cooldown' : null));
        const waits = [];
        const real = chatLook.TRIES.center;
        chatLook.TRIES.center = [[['pan', 0], ['slow', 0]]];
        try {
            await assert.rejects(look(slow, 'rob_7', 'usr_1', 'center', { wait: async (ms) => { waits.push(ms); } }), (e) => e.code === 'bot.cooldown');
        } finally { chatLook.TRIES.center = real; }
        assert.deepStrictEqual(waits, [], `Bot's 5000 ms is more than ${chatLook.MAX_WAIT_MS} ms: no wait, no retry`);
    }

    // Review of 7e651443: no stale completion. A newer camera word on the same robot during centre's wait wins: the old
    // centre sends nothing more and ends as superseded, so the head stays where the newer word put it.
    {
        const bot = fakeBot(['pan', 'tilt'], (name, n) => (name === 'tilt' && n === 3 ? 'bot.cooldown' : null));
        let newer;
        const old = look(bot, 'rob_8', 'usr_1', 'center', { wait: async () => { newer = await look(bot, 'rob_8', 'usr_2', 'up'); } });
        await assert.rejects(old, (e) => e instanceof chatLook.LookSuperseded && e.code === 'look.superseded');
        assert.deepStrictEqual(newer, { result: 'ack' });
        assert.deepStrictEqual(moves(bot).map((m) => [m[1], m[2]]), [['head', 0], ['pan', 0], ['tilt', 0], ['head', 1], ['tilt', 1]],
            'the old centre\'s tilt 0 never lands after the newer tilt 1');
        // A look on another robot does not supersede this one.
        const two = fakeBot(['pan', 'tilt'], (name, n) => (name === 'tilt' && n === 3 ? 'bot.cooldown' : null));
        const out = await look(two, 'rob_9', 'usr_1', 'center', { wait: async () => { await look(fakeBot(['head']), 'rob_10', 'usr_1', 'up'); } });
        assert.deepStrictEqual(out, { result: 'ack' });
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

    // Recognition is defined in one place (WORDS) and the docs name exactly those words: the README and the docs page
    // list every camera word as Chat's viewers type it (head_up and head_down are typed !headup and !headdown).
    {
        const typed = Object.keys(chatLook.WORDS).map((w) => `!${w.replace('_', '')}`).sort();
        const readme = fs.readFileSync(path.join(__dirname, '..', 'README.md'), 'utf8');
        const page = fs.readFileSync(path.join(__dirname, '..', 'public', 'fragments', 'documentation.html'), 'utf8');
        const named = (text) => [...new Set((text.match(/!(?:look|head)[a-z]+/g) || []))].sort();
        assert.deepStrictEqual(named(readme), typed, 'the README names exactly the camera words');
        assert.deepStrictEqual(named(page), typed, 'the docs page names exactly the camera words');
        for (const w of typed) assert.strictEqual(wordOf(w === '!headup' ? 'head_up' : w === '!headdown' ? 'head_down' : `button:${w.slice(1)}`) !== null, true, w);
    }

    console.log('chat-look: ok');
})().catch((err) => { console.error(err); process.exit(1); });
