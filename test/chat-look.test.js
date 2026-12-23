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

    // Review of 0b327ad8, final settlement: two looks on one robot whose answers come back late. A robot whose answers
    // are held until the test lets each go (inert: no device, only Bot's answers), in both orders.
    const heldBot = () => {
        const held = [];
        let arrived = null;
        const bot = {
            BotRefusal, held,
            next: () => new Promise((resolve) => { arrived = resolve; }),
            command(robotId, subject, body) {
                return new Promise((resolve, reject) => {
                    held.push({ body, resolve, reject });
                    if (arrived) { const a = arrived; arrived = null; a(); }
                });
            },
        };
        return bot;
    };
    const settle = (p) => p.then((out) => ({ out }), (err) => ({ err }));
    for (const order of ['newer answered first', 'older answered first']) {
        // An ack that comes back after a newer camera word began is not the older look's success: it is superseded, and
        // the newer look's own answer is its outcome.
        const bot = heldBot();
        let seen = bot.next();
        const older = settle(look(bot, `rob_late_${order}`, 'usr_1', 'left'));
        await seen;
        seen = bot.next();
        const newer = settle(look(bot, `rob_late_${order}`, 'usr_2', 'right'));
        await seen;
        assert.deepStrictEqual(bot.held.map((h) => [h.body.value.name, h.body.value.value]), [['pan', -1], ['pan', 1]], order);
        const [first, second] = order === 'newer answered first' ? [bot.held[1], bot.held[0]] : [bot.held[0], bot.held[1]];
        first.resolve({ result: 'ack' });
        if (order === 'newer answered first') assert.deepStrictEqual(await newer, { out: { result: 'ack' } }, order);
        second.resolve({ result: 'ack' });
        const old = await older;
        assert.ok(old.err instanceof chatLook.LookSuperseded && old.err.code === 'look.superseded', `${order}: the older ack is superseded, got ${JSON.stringify(old)}`);
        assert.deepStrictEqual(await newer, { out: { result: 'ack' } }, `${order}: the newer look is its own ack`);

        // Bot's refusal, nack or expiry of the older look stays its answer however late it comes back: a refusal is
        // never turned into "superseded", and the newer look's answer is still its own.
        for (const late of [{ refuse: 'bot.not_your_turn' }, { result: 'nack', code: 'bot.device_error' }, { result: 'expired' }]) {
            const b = heldBot();
            let s = b.next();
            const o = settle(look(b, `rob_refused_${order}`, 'usr_1', 'up'));
            await s;
            s = b.next();
            const n = settle(look(b, `rob_refused_${order}`, 'usr_2', 'down'));
            await s;
            const answerOld = () => (late.refuse ? b.held[0].reject(new BotRefusal(late.refuse, 'wait for your turn')) : b.held[0].resolve(late));
            if (order === 'newer answered first') { b.held[1].resolve({ result: 'ack' }); answerOld(); } else { answerOld(); b.held[1].resolve({ result: 'ack' }); }
            const got = await o;
            if (late.refuse) assert.ok(got.err instanceof BotRefusal && got.err.code === late.refuse, `${order}: the late refusal stands, got ${JSON.stringify(got)}`);
            else assert.deepStrictEqual(got, { out: late }, `${order}: Bot's late ${late.result} stands`);
            assert.deepStrictEqual(await n, { out: { result: 'ack' } }, `${order}: the newer look is unaffected`);
        }
    }

    // Review of e972aa68: a camera word Bot refuses (another account that may not move this robot, a cooldown, sole
    // control …) never reached the head, so it supersedes nothing. It used to: the newest look was claimed when a word
    // began, so a refused !lookup typed during an operator's centre cancelled the centre's tilt 0 (the head stayed
    // tilted), and a refused word in flight turned an operator's acked look into look.superseded.
    {
        const bot = fakeBot(['pan', 'tilt'], (name, n) => (name === 'tilt' && n === 3 ? 'bot.cooldown' : n === 4 ? 'bot.not_an_operator' : null));
        let refused = null;
        const out = await look(bot, 'rob_12', 'usr_1', 'center', {
            wait: async () => { await look(bot, 'rob_12', 'usr_2', 'up').catch((e) => { refused = e; }); },
        });
        assert.ok(refused && refused.code === 'bot.not_an_operator', 'the other account is refused by Bot');
        assert.deepStrictEqual(out, { result: 'ack' }, 'the operator\'s centre is not superseded by a refused word');
        assert.deepStrictEqual(moves(bot).map((m) => [m[1], m[2]]), [['head', 0], ['pan', 0], ['tilt', 0], ['head', 1], ['tilt', 0]],
            'the centre\'s tilt 0 is still sent after the refused word');
    }
    for (const order of ['newer answered first', 'older answered first']) {
        // The newer word refused by Bot: the older look's ack is its success, in both orders.
        const bot = heldBot();
        let seen = bot.next();
        const older = settle(look(bot, `rob_13_${order}`, 'usr_1', 'left'));
        await seen;
        seen = bot.next();
        const newer = settle(look(bot, `rob_13_${order}`, 'usr_2', 'right'));
        await seen;
        const refuseNewer = () => bot.held[1].reject(new BotRefusal('bot.not_an_operator', 'not an operator'));
        if (order === 'newer answered first') { refuseNewer(); bot.held[0].resolve({ result: 'ack' }); } else { bot.held[0].resolve({ result: 'ack' }); refuseNewer(); }
        assert.deepStrictEqual(await older, { out: { result: 'ack' } }, `${order}: a refused newer word does not supersede`);
        const n = await newer;
        assert.ok(n.err instanceof BotRefusal && n.err.code === 'bot.not_an_operator', order);
        // A newer word whose answer is lost (Bot timed out: it may have reached the head) still supersedes.
        const b = heldBot();
        let s = b.next();
        const o = settle(look(b, `rob_14_${order}`, 'usr_1', 'left'));
        await s;
        s = b.next();
        const lost = settle(look(b, `rob_14_${order}`, 'usr_2', 'right'));
        await s;
        const loseNewer = () => b.held[1].reject(new Error('timeout'));
        if (order === 'newer answered first') { loseNewer(); b.held[0].resolve({ result: 'ack' }); } else { b.held[0].resolve({ result: 'ack' }); loseNewer(); }
        const got = await o;
        assert.ok(got.err instanceof chatLook.LookSuperseded, `${order}: an uncertain newer word supersedes, got ${JSON.stringify(got)}`);
        assert.ok((await lost).err, order);
    }

    // Review of 0b327ad8, refusal versus unsupported: the same bot.command_not_allowed is "the robot cannot" only in Bot's
    // words for that; the owner's allowlist, or a refusal with no words, is the person's refusal.
    {
        const { unsupported } = chatLook;
        assert.strictEqual(unsupported(new BotRefusal('bot.command_not_allowed', 'this robot takes no actuator commands')), true);
        assert.strictEqual(unsupported(new BotRefusal('bot.command_not_allowed', 'this robot has no such button')), true);
        assert.strictEqual(unsupported(new BotRefusal('bot.unknown_actuator', 'this robot has no actuator pan')), true);
        assert.strictEqual(unsupported(new BotRefusal('bot.command_not_allowed', 'actuator is not allowed for queue')), false, 'the role\'s allowlist');
        assert.strictEqual(unsupported(new BotRefusal('bot.command_not_allowed', 'Only the owner and Mods change the robot\'s settings.')), false);
        assert.strictEqual(unsupported(new BotRefusal('bot.command_not_allowed')), false, 'no words: a refusal');
        assert.strictEqual(unsupported(new BotRefusal('bot.not_your_turn', 'this robot takes no actuator commands')), false);
        assert.strictEqual(unsupported(null), false);
        // The look itself passes Bot's allowlist refusal on unchanged, and tries no other head after it.
        const bot = fakeBot(['pan', 'tilt'], (name) => (name === 'head' ? 'bot.command_not_allowed' : null));
        await assert.rejects(look(bot, 'rob_11', 'usr_1', 'up'), (e) => e instanceof BotRefusal && e.code === 'bot.command_not_allowed' && !unsupported(e));
        assert.strictEqual(bot.sent.length, 1);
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
