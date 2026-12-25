/**
 * Robots per stream slot (12-12, Maticus: "the robot or game per stream is important. as is i can't run two robots").
 * A slot shows its own robot, none, or the channel's (managed_streams.bot_attach, server/bot/embed.js robotFor). These
 * answer the questions that name a channel, not a stream:
 *
 *   shownRobots(channel)  → the robots the channel's live streams show, oldest stream first (none live: [])
 *   chatRobotFor(channel) → the robot chat's !forward, !say … and the deck drive: Chat names only the channel, so with
 *                           streams live it is the one robot they show (the channel's own when it is among several,
 *                           else the oldest live stream's), none when none of them shows one; offline, the channel's
 *   streamRobotFor(channel, streamId) → the robot a chat word goes to when Chat also names the stream the chatter
 *                           watches (plan card 84). Off unless LIVE_CHAT_STREAM_ROBOT=1: off, or with no stream named,
 *                           chatRobotFor's answer as before. On, a named stream must be a live (not agent) stream of
 *                           this channel, and the robot its slot shows must be one the channel's owner owns or runs on
 *                           Bot (owner, mod or operator: bot-client runsRobot, the rule binding uses, asked on every
 *                           word, no cache, so a role taken back stops the next word and a binding made before binding
 *                           asked Bot is covered); anything else (none shown, an ended or another channel's stream, a
 *                           robot the owner neither owns nor runs, no Network subject) is no robot; the stream and the
 *                           channel are read again after Bot answers, so a stream that ended or a slot or channel robot
 *                           that changed meanwhile is no robot too. A lookup that fails (the database, Network's
 *                           subject, Bot) throws BotUnavailable, never "none"
 *   mayTicket(channel, robotId) → whether the channel page may hand out a Drive ticket for that robot: the channel's
 *                           own, or one any of its slots shows
 */
'use strict';

const db = require('../db/database');
const embed = require('./embed');

async function liveSlots(channel) {
    return await db.all(`
        SELECT ms.bot_attach FROM streams s
        LEFT JOIN managed_streams ms ON ms.id = s.managed_stream_id
        WHERE s.user_id = ? AND s.is_live = 1 AND COALESCE(ms.kind, 'normal') <> 'agent'
        ORDER BY s.started_at ASC
    `, [channel.user_id]);
}

async function shownRobots(channel) {
    if (!channel) return [];
    const rows = await liveSlots(channel);
    return [...new Set(rows.map((r) => embed.robotFor(channel, r)).filter(Boolean))];
}

async function chatRobotFor(channel) {
    if (!channel) return null;
    const own = embed.validRobotId(channel.bot_robot_id) ? channel.bot_robot_id : null;
    let rows;
    try { rows = await liveSlots(channel); } catch { return own; }
    if (!rows.length) return own;
    const shown = [...new Set(rows.map((r) => embed.robotFor(channel, r)).filter(Boolean))];
    if (!shown.length) return null;
    return own && shown.includes(own) ? own : shown[0];
}

/** The per-stream chat robot (plan card 84), off unless LIVE_CHAT_STREAM_ROBOT=1 (read at call time). */
function perStreamEnabled() {
    return process.env.LIVE_CHAT_STREAM_ROBOT === '1';
}

/**
 * Whether the channel's owner owns or runs this robot on Bot now (bot-client runsRobot: owner, mod or operator, the same
 * rule as binding it, server/bot/may-bind.js, and the agent kill switch, kill.js). No Network subject: false. Network's
 * subject lookup or Bot failing (unreachable, refusing, a malformed answer) throws BotUnavailable: an outage is not "not
 * theirs" (Chat stays quiet for two minutes on no_robot, 20 s on robot_unavailable).
 */
async function ownerRuns(channel, robotId) {
    if (!embed.validRobotId(robotId)) return false;
    const bot = require('./bot-client');
    let subject;
    try { subject = await require('../auth/identity-sync').subjectOf(channel.user_id); }
    catch (err) { throw new bot.BotUnavailable(`subject lookup failed: ${err && err.message}`); }
    if (!subject) return false;
    try { return await bot.runsRobot(robotId, subject) === true; }
    catch (err) { throw err instanceof bot.BotUnavailable ? err : new bot.BotUnavailable(String(err && err.message)); }
}

/** A failed database read, as the outage it is (BotUnavailable), so the route answers robot_unavailable. */
async function lookup(what, read) {
    try { return await read(); }
    catch (err) { throw new (require('./bot-client').BotUnavailable)(`${what} lookup failed: ${err && err.message}`); }
}

/** → the robot id, or null when there is none to send to; throws BotUnavailable when a lookup it needs failed. */
async function streamRobotFor(channel, streamId) {
    if (!channel) return null;
    if (!perStreamEnabled() || streamId === undefined || streamId === null || streamId === '') return chatRobotFor(channel);
    const id = Number(streamId);
    if (!Number.isSafeInteger(id) || id <= 0) return null;
    const robot = await lookup('stream', () => namedSlotRobot(channel, id));
    if (!robot || !await ownerRuns(channel, robot)) return null;
    // Bot's answer can take up to its timeout: meanwhile the stream may have ended, its slot may show another robot or
    // none, or the channel's robot may be unbound. Read both again, so the word goes only to the robot shown now.
    return await lookup('stream', async () => {
        const now = await db.getChannelByUserId(channel.user_id);
        return now && await namedSlotRobot(now, id) === robot ? robot : null;
    });
}

/** The robot the named live (not agent) stream of this channel shows, or null. A failed read throws. */
async function namedSlotRobot(channel, id) {
    const row = await db.get(`
        SELECT ms.bot_attach FROM streams s
        LEFT JOIN managed_streams ms ON ms.id = s.managed_stream_id
        WHERE s.id = ? AND s.user_id = ? AND s.is_live = 1 AND COALESCE(ms.kind, 'normal') <> 'agent'
    `, [id, channel.user_id]);
    return row ? embed.robotFor(channel, row) : null;
}

async function mayTicket(channel, robotId) {
    if (!channel || !embed.validRobotId(robotId)) return false;
    if (channel.bot_robot_id === robotId) return true;
    const rows = await db.all('SELECT bot_attach FROM managed_streams WHERE user_id = ? AND bot_attach IS NOT NULL', [channel.user_id]);
    return rows.some((r) => embed.slotRobot(r) === robotId);
}

module.exports = { shownRobots, chatRobotFor, streamRobotFor, perStreamEnabled, mayTicket };
