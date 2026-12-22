/**
 * Chat's camera words (plan 177, the owner 2026-11-30 on the Adeept: the camera's pan and tilt must go the right way,
 * come back to centre and stay inside what the head can reach). Each word points the robot's head at one fixed spot, so
 * the same word always does the same thing:
 *
 *   !headup / !lookup      the top of the head's reach        !lookleft / !lookright   the left or right end of it
 *   !headdown / !lookdown  the bottom of it                   !lookcenter (centre, !headcenter)  straight ahead
 *
 * A look is a place, not a held key: it goes without a pulse (`ms`), like the look pad on Bot's panel, so the head
 * finishes its move instead of stopping wherever 600 ms ran out. Bot still decides everything else: who may look, its
 * cooldown, the owner's look range (it cuts every pan and tilt to what the head really reaches, OpenVibe.Bot
 * server/look-range.js), the owner's longest command and the head's own capped speed. Nothing here touches the drive:
 * a look never carries a drive speed and a drive word never moves the head.
 *
 * Which head a robot has is learnt from Bot's answer, with nothing spent: a head that only nods (Cozmo, LOOI) is `head`;
 * a pan-tilt head (Adeept) is `pan` and `tilt`; Bot refuses a name the robot does not have as bot.unknown_actuator
 * before any cooldown or turn is used. Up is + on head and tilt, right is + on pan (Bot's look pad).
 *
 *   wordOf(command)   → 'up' | 'down' | 'left' | 'right' | 'center' for Chat's command (head_up, button:lookleft …), or null
 *   look(bot, robotId, subject, where, { id, wait })
 *                     → Bot's answer to the first command; a refusal throws (bot.command_not_allowed: the robot has no
 *                       head commands at all, and the route presses its button of the same name instead)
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

// The second command of a pair (centre's tilt after its pan) may meet Bot's cooldown between head commands: it goes
// once more after the wait Bot names, never longer than this.
const MAX_WAIT_MS = 2000;

function wordOf(command) {
    const m = /^(?:button:)?([a-z_]+)$/.exec(String(command || ''));
    if (!m) return null;
    // head_up and head_down are Chat's own words; as a button they stay the robot's button of that name.
    if (command.startsWith('button:') && m[1].includes('_')) return null;
    return Object.prototype.hasOwnProperty.call(WORDS, m[1]) ? WORDS[m[1]] : null;
}

function waitOf(err) {
    const m = /wait (\d+) ms/.exec(String((err && err.message) || ''));
    return Math.min(MAX_WAIT_MS, m ? Number(m[1]) + 50 : 600);
}

async function look(bot, robotId, subject, where, { id = () => `chat-${require('crypto').randomUUID()}`, wait = setTimeout } = {}) {
    const tries = TRIES[where];
    if (!tries) throw new Error(`no such look: ${where}`);
    const send = (name, value) => bot.command(robotId, subject, { id: id(), kind: 'actuator', value: { name, value } });
    let refusal = null;
    for (const commands of tries) {
        let out;
        try { out = await send(...commands[0]); } catch (err) {
            if (err instanceof bot.BotRefusal && err.code === 'bot.unknown_actuator') { refusal = refusal || err; continue; }
            throw err;
        }
        for (const [name, value] of commands.slice(1)) {
            try { await send(name, value); } catch (err) {
                if (!(err instanceof bot.BotRefusal) || err.code !== 'bot.cooldown') continue;
                const t = wait(() => send(name, value).catch(() => {}), waitOf(err));
                if (t && typeof t.unref === 'function') t.unref();
            }
        }
        return out;
    }
    throw refusal;
}

module.exports = { wordOf, look, WORDS, TRIES };
