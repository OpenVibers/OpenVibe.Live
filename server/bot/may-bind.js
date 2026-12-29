/**
 * Whether a Live user may put a Bot robot on their channel or one of their stream slots (audit 12-24): only a robot
 * they own or run on OpenVibe.Bot (owner, mod or operator there), asked of Bot at the moment of binding. The binding
 * decides which robot the channel's chat drives, its panel shows, and its agent stream's end stops.
 *
 *   refusal(userId, robotId) → null when they may, else { status, error } to answer with:
 *                              409 no Network account linked, 403 not theirs, 503 Bot could not say
 *
 * Unbinding (no robot) needs no check, and neither does the slot choice "the channel's robot".
 */
'use strict';

async function refusal(userId, robotId) {
    const subject = await require('../auth/identity-sync').subjectOf(userId);
    if (!subject) return { status: 409, error: 'Sign in again on OpenVibe.Live to add a robot.' };
    const bot = require('./bot-client');
    try {
        if (await bot.runsRobot(robotId, subject)) return null;
    } catch {
        return { status: 503, error: 'OpenVibe.Bot did not answer. Try again in a moment.' };
    }
    return { status: 403, error: 'You can only add a robot you own or run on OpenVibe.Bot.' };
}

module.exports = { refusal };
