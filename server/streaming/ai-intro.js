'use strict';
/**
 * The AI card on Go live (the owner, change list 11): someone who has never streamed sees, before the Go live button,
 * what the AI does for them, each with the switch that already exists for it. The card goes for good after their
 * first stream (a row in `streams`) or one press on Got it, kept on the account (app_state `ai_intro_done:<user id>`,
 * as first-stream-followup.js keeps its own). The card stores no switch of its own.
 *
 *   shouldShow(userId)  true only when both reads answer and say: no stream yet, not dismissed. A failed read throws.
 *   done(userId)        records Got it; a second press keeps the first time.
 */
const db = require('../db/database');

const stateKey = (userId) => `ai_intro_done:${userId}`;

function userIdOf(userId) {
    const id = Number(userId);
    if (!Number.isSafeInteger(id) || id <= 0) throw new Error('no account');
    return id;
}

async function shouldShow(userId) {
    const id = userIdOf(userId);
    if (await db.getState(stateKey(id)) != null) return false;
    const streamed = await db.get('SELECT 1 AS one FROM streams WHERE user_id = ? LIMIT 1', [id]);
    return !streamed;
}

async function done(userId) {
    const id = userIdOf(userId);
    await db.run('INSERT INTO app_state (key, value) VALUES (?, ?) ON CONFLICT (key) DO NOTHING', [stateKey(id), new Date().toISOString()]);
}

module.exports = { shouldShow, done, stateKey };
