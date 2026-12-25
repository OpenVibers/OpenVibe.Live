/**
 * Chat's camera words (plan 177, the owner 2026-11-30 on the Adeept: the camera's pan and tilt must go the right way,
 * come back to centre and stay inside what the head can reach). Each word points the robot's head at one fixed spot, so
 * the same word always does the same thing:
 *
 *   !headup / !lookup      the top of the head's reach        !lookleft / !lookright   the left or right end of it
 *   !headdown / !lookdown  the bottom of it                   !lookcenter / !lookcentre / !headcenter / !headcentre
 *                                                             straight ahead
 *
 * Which words are camera words (WORDS, the only list; README and the docs page name exactly these): OpenVibe.Chat sends
 * its own !headup and !headdown as head_up and head_down, and any other !word that is not one of the channel's sounds as
 * button:<word>. So a channel sound of the same name plays instead of the look (Chat asks its sounds first), and a
 * button:<word> camera word asks the robot's stage first like every other button word (the route); only then is it a
 * look. A robot's own button named head_up stays its button (button:head_up is not a camera word).
 *
 * A look is a place, not a held key: it goes without a pulse (`ms`), like the look pad on Bot's panel, so the head
 * finishes its move instead of stopping wherever 600 ms ran out. Bot still decides everything else: who may look, its
 * cooldown, the owner's look range (it cuts every pan and tilt to what the head really reaches, OpenVibe.Bot
 * server/look-range.js), the owner's longest command and the head's own capped speed. Nothing here touches the drive:
 * a look never carries a drive speed and a drive word never moves the head.
 *
 * Which head a robot has is learnt from Bot's answer: a head that only nods (Cozmo, LOOI) is `head`; a pan-tilt head
 * (Adeept) is `pan` and `tilt`; Bot refuses a name the robot does not have as bot.unknown_actuator. Up is + on head and
 * tilt, right is + on pan (Bot's look pad).
 *
 * The outcome is only ever what Bot confirmed (review of 7e651443):
 * - A look is done when every command of it answered `ack`. The first answer that is not (`nack`, `expired`) is the
 *   look's answer, and nothing after it is sent.
 * - Any refusal of any command of it is thrown as Bot said it (not your turn, sole control, the role's allowlist …):
 *   centre's pan going while its tilt is refused is a refused centre, never a quiet success.
 * - Centre's tilt may meet Bot's cooldown between head commands: it goes once more after the wait Bot names, inside
 *   the same request (at most MAX_WAIT_MS; a longer wait is the cooldown refusal). Before each later command the look
 *   checks it is still the robot's newest look: a newer camera word on the same robot (from anyone) that may have
 *   moved the head ends it with LookSuperseded, so an old centre never lands on top of a newer look. A newer word Bot
 *   refused never reached the head and supersedes nothing (review of e972aa68: a viewer who may not look could
 *   otherwise cancel an operator's centre); one still waiting for Bot's first answer is waited for.
 * - Final settlement (review of 0b327ad8): an ack is the look's success only while it is still the robot's newest
 *   look. Bot's ack that comes back after a newer camera word reached the head, whether before or after the newer
 *   one's own answer, settles as LookSuperseded: the head is the newer word's, so the older one is not said as done. A refusal,
 *   `nack` or `expired` is Bot's own answer and stays the look's answer however late it comes.
 * - Refusal versus unsupported (review of 0b327ad8): Bot answers bot.command_not_allowed both for a robot that cannot
 *   take the command at all and for a person the owner's allowlist refuses. unsupported(err) is true only for Bot's
 *   words for the first (OpenVibe.Bot server/domain: "this robot takes no actuator commands", "this robot has no such
 *   button", and bot.unknown_actuator); any other refusal, or one with no words, is the person's refusal and stands.
 *
 *   wordOf(command)   → 'up' | 'down' | 'left' | 'right' | 'center' for Chat's command (head_up, button:lookleft …), or null
 *   look(bot, robotId, subject, where, { id, wait })
 *                     → Bot's answer: the last `ack`, or the first answer that was not an ack; a refusal throws
 *                       (bot.command_not_allowed: the robot has no head commands, or the viewer's role may not use
 *                       them; the route presses the button of the same name only when unsupported(err), and this
 *                       refusal stands if the robot has no such button either)
 *   unsupported(err)  → true when Bot's refusal says the robot cannot take the command, false for a refusal of the person
 */
'use strict';

const WORDS = {
    head_up: 'up', head_down: 'down',
    lookup: 'up', lookdown: 'down', lookleft: 'left', lookright: 'right',
    lookcenter: 'center', lookcentre: 'center', headcenter: 'center', headcentre: 'center',
};

// Each spot as tries in order, each try the commands it takes: the first try a robot knows is the one used.
const TRIES = {
    up: [[['head', 1]], [['tilt', 1]]],
    down: [[['head', -1]], [['tilt', -1]]],
    left: [[['pan', -1]]],
    right: [[['pan', 1]]],
    center: [[['head', 0]], [['pan', 0], ['tilt', 0]]],
};

// The longest wait for Bot's cooldown between the commands of one look; a longer one is the cooldown refusal.
const MAX_WAIT_MS = 2000;

// Which looks may have moved each robot's head (review of e972aa68): a look counts from the first of its commands that
// Bot did not refuse (an answer of any kind, or none: a lost answer may have reached the head). A word Bot refused
// never reached the head, so it supersedes nothing: another account that may not look, a cooldown, sole control.
const reached = new Map();   // robot id → the newest look number that may have moved the head
const undecided = new Map(); // robot id → Map(look number → a promise that settles once that look reached or ended)
let looks = 0;

class LookSuperseded extends Error {
    constructor() { super('a newer camera word on this robot came first'); this.code = 'look.superseded'; }
}

function wordOf(command) {
    const m = /^(?:button:)?([a-z_]+)$/.exec(String(command || ''));
    if (!m) return null;
    // head_up and head_down are Chat's own words; as a button they stay the robot's button of that name.
    if (command.startsWith('button:') && m[1].includes('_')) return null;
    return Object.prototype.hasOwnProperty.call(WORDS, m[1]) ? WORDS[m[1]] : null;
}

// The wait Bot names in a cooldown refusal, or null when it names none or more than MAX_WAIT_MS.
function waitOf(err) {
    const m = /wait (\d+) ms/.exec(String((err && err.message) || ''));
    if (!m) return null;
    const ms = Number(m[1]) + 50;
    return ms <= MAX_WAIT_MS ? ms : null;
}

// Bot's words when the robot cannot take a command at all, as against refusing it to this person (OpenVibe.Bot
// server/domain/index.js prepare and buildValue; its role allowlist says "<kind> is not allowed for <role>").
const UNSUPPORTED = /^this robot (?:takes no [a-z_]+ commands|has no such button)$/;
function unsupported(err) {
    if (!err) return false;
    if (err.code === 'bot.unknown_actuator') return true;
    return err.code === 'bot.command_not_allowed' && UNSUPPORTED.test(String(err.message || ''));
}

const confirmed = (out) => !!out && out.result === 'ack';
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function look(bot, robotId, subject, where, { id = () => `chat-${require('crypto').randomUUID()}`, wait = sleep } = {}) {
    const tries = TRIES[where];
    if (!tries) throw new Error(`no such look: ${where}`);
    const mine = ++looks;
    let decide;
    const decided = new Promise((resolve) => { decide = resolve; });
    if (!undecided.has(robotId)) undecided.set(robotId, new Map());
    undecided.get(robotId).set(mine, decided);
    const reach = () => {
        if ((reached.get(robotId) || 0) < mine) {
            reached.delete(robotId);
            reached.set(robotId, mine);
            if (reached.size > 2000) reached.delete(reached.keys().next().value);
        }
        decide();
    };
    // Still the robot's newest look: no newer one may have moved the head. A newer one still waiting for Bot's first
    // answer is waited for (one command, bounded by Bot's own deadline), so neither order of answers decides wrong.
    const current = async () => {
        for (;;) {
            if ((reached.get(robotId) || 0) > mine) throw new LookSuperseded();
            const open = [...(undecided.get(robotId) || new Map())].filter(([n]) => n > mine).map(([, p]) => p);
            if (!open.length) return;
            await Promise.all(open);
        }
    };
    const send = (name, value) => bot.command(robotId, subject, { id: id(), kind: 'actuator', value: { name, value } })
        .then((out) => { reach(); return out; }, (err) => { if (!(err instanceof bot.BotRefusal)) reach(); throw err; });
    const steps = async () => {
        let refusal = null;
        for (const commands of tries) {
            let out;
            try { out = await send(...commands[0]); } catch (err) {
                if (err instanceof bot.BotRefusal && err.code === 'bot.unknown_actuator') { refusal = refusal || err; continue; }
                throw err;
            }
            if (!confirmed(out)) return out;
            for (const [name, value] of commands.slice(1)) {
                await current();
                try { out = await send(name, value); } catch (err) {
                    const ms = err instanceof bot.BotRefusal && err.code === 'bot.cooldown' ? waitOf(err) : null;
                    if (ms == null) throw err;
                    await wait(ms);
                    await current();
                    out = await send(name, value);
                }
                if (!confirmed(out)) return out;
            }
            // Settled: Bot acked every command, but a newer camera word that may have moved the head owns it now.
            await current();
            return out;
        }
        throw refusal;
    };
    try { return await steps(); } finally {
        decide();
        const open = undecided.get(robotId);
        if (open) { open.delete(mine); if (!open.size) undecided.delete(robotId); }
    }
}

module.exports = { wordOf, look, unsupported, LookSuperseded, WORDS, TRIES, MAX_WAIT_MS };
