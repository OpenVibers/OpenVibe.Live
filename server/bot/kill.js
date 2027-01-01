'use strict';
/**
 * The kill switch's reach into OpenVibe.Bot (Agent Streams S7, design 2026-11-06 §6).
 *
 * When an agent stream ends — the owner's End, a moderator's end control, a ticket revoke or the sweep — and the
 * stream's channel is bound to a robot (`channels.bot_robot_id`), Live tells Bot to stop that robot. Bot's own rules
 * still hold: its owner may always stop it, and Live's internal call carries the deployment's shared secret. Only a
 * robot the channel's owner owns or runs on Bot is stopped, asked of Bot right before the stop (so a binding made
 * before that was checked, or a role taken back since, sends nothing), and the stop names that person (`subject`). With
 * `BOT_KILL_URL` unset (and in tests) this is a no-op: a stream ending never fails because Bot is down.
 *
 * This is not a second control path for chat: nothing in Chat, and neither S5 nor S6, reaches this. Only the owner's
 * kill switch (and the stream ending, which the owner can press) does.
 */
const db = require('../db/database');

const URL_BASE = () => String(process.env.BOT_KILL_URL || '').trim().replace(/\/+$/, '');
const SECRET = () => String(process.env.BOT_KILL_SECRET || '');
const TIMEOUT_MS = 2500;

function configured() { return !!URL_BASE() && !!SECRET(); }

/** The robot bound to this agent stream's channel and the channel's owner, or null. */
async function boundTo(row) {
    if (!row || !row.channel_id) return null;
    try {
        const channel = await db.get('SELECT bot_robot_id, user_id FROM channels WHERE id = ?', [row.channel_id]);
        const id = channel && String(channel.bot_robot_id || '');
        return /^rob_[A-Za-z0-9_-]{4,60}$/.test(id) ? { robotId: id, userId: channel.user_id } : null;
    } catch { return null; }
}

/** The robot bound to this agent stream's channel, or null. */
async function robotFor(row) {
    const bound = await boundTo(row);
    return bound ? bound.robotId : null;
}

/** The channel owner's Network subject when they own or run the robot on Bot now; else why not (a failed lookup is a no). */
async function runnerOf(robotId, userId) {
    let subject = null;
    try { subject = await require('../auth/identity-sync').subjectOf(userId); } catch { /* none */ }
    if (!subject) return { reason: 'bot_kill_no_subject' };
    const bot = require('./bot-client');
    try {
        return await bot.runsRobot(robotId, subject) ? { subject } : { reason: 'bot_not_theirs' };
    } catch { return { reason: 'bot_role_unknown' }; }
}

/**
 * Stop the robot bound to this stream's channel, if there is one and Bot is configured. Resolves to
 * { stopped, robot_id } either way; a Bot failure is logged, never thrown into the stream's end. timeoutMs is how long
 * Bot's answer is waited for (2.5 s); a test whose Bot is in its own process, behind a database in that process too,
 * gives it longer, since there the time measures the test's machine, not Bot.
 */
async function stop(row, { fetchImpl = globalThis.fetch, timeoutMs = TIMEOUT_MS } = {}) {
    const bound = await boundTo(row);
    if (!bound) return { stopped: false, robot_id: null };
    const { robotId } = bound;
    if (!configured()) return { stopped: false, robot_id: robotId, reason: 'bot_kill_unconfigured' };
    const runner = await runnerOf(robotId, bound.userId);
    if (!runner.subject) {
        console.warn(`[AgentStream] No stop sent to ${robotId}: ${runner.reason}`);
        return { stopped: false, robot_id: robotId, reason: runner.reason };
    }
    try {
        const res = await fetchImpl(`${URL_BASE()}/internal/robots/${encodeURIComponent(robotId)}/stop`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-OV-Bot-Kill': SECRET() },
            body: JSON.stringify({ reason: 'agent_stream_ended', stream_id: row.public_id || null, subject: runner.subject }),
            signal: AbortSignal.timeout(timeoutMs),
        });
        if (!res.ok) {
            console.warn(`[AgentStream] Bot did not stop ${robotId}: ${res.status}`);
            return { stopped: false, robot_id: robotId, reason: `bot_${res.status}` };
        }
        return { stopped: true, robot_id: robotId };
    } catch (err) {
        console.warn(`[AgentStream] Bot stop of ${robotId} failed: ${err.message}`);
        return { stopped: false, robot_id: robotId, reason: 'bot_unreachable' };
    }
}

module.exports = { stop, robotFor, configured, URL_BASE };
