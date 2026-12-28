/**
 * What a refusal from Bot means, in a viewer's words (Bot's codes, OpenVibe.Bot docs/protocol.md §2). Chat's robot words
 * (server/chat/live-context-routes.js) and the deck's head presets (server/elements/press.js) say the same thing.
 *
 *   refusalWords(err, { look })  → the words for Bot's refusal, or null when Bot's own wording is the answer (a cooldown);
 *                                  `look` for a camera word or head preset, whose allowlist refusal is the person's
 */
'use strict';

const ROBOT_REFUSALS = {
    'bot.not_an_operator': 'You cannot drive this robot. Its owner decides who may. If it takes turns, type !drive to get in line.',
    'bot.not_your_turn': 'It is not your turn at the robot yet.',
    'bot.turn_budget': 'You have used this turn\'s presses. You can still drive until the turn ends.',
    'bot.robot_not_ready': 'Your turn is paused and keeps its time: the robot is not ready.',
    'bot.not_a_queue': 'This robot does not take turns: its owner decides who drives.',
    'bot.sign_in': 'Sign in to take a turn driving the robot.',
    'bot.cooldown': null,
    'bot.device_offline': 'The robot is offline.',
    'bot.command_not_allowed': 'This robot does not do that.',
    'bot.unknown_actuator': 'This robot does not do that.',
    'bot.robot_not_found': 'This channel\'s robot no longer exists.',
};
// bot.command_not_allowed for a camera word when it is the owner's allowlist, not the robot (chatLook.unsupported).
const LOOK_NOT_ALLOWED = 'The robot\'s owner does not let you move its camera.';

function refusalWords(err, { look = false } = {}) {
    const code = err && err.code;
    if (look && code === 'bot.command_not_allowed' && !require('./chat-look').unsupported(err)) return LOOK_NOT_ALLOWED;
    return Object.prototype.hasOwnProperty.call(ROBOT_REFUSALS, code) ? ROBOT_REFUSALS[code] : ((err && err.message) || 'The robot refused that.');
}

module.exports = { ROBOT_REFUSALS, LOOK_NOT_ALLOWED, refusalWords };
