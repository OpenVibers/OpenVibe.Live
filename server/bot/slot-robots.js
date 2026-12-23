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
 *                           this channel, and the robot its slot shows must be one Bot lists as the channel owner's own
 *                           (robotsOf, asked on every word, no cache); anything else (none shown, an ended or another
 *                           channel's stream, a robot the owner does not own, no Network subject) is no robot: a
 *                           slot's robot id is typed in, never checked with Bot when it is saved. A lookup that fails
 *                           (the database, Network's subject, Bot) throws BotUnavailable, never "none"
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
 * Whether Bot lists this robot as one the channel's owner owns, asked now (a robot given away or removed stops at once).
 * No Network subject: false. Network's subject lookup or Bot failing (unreachable, refusing, a malformed answer) throws
 * BotUnavailable: an outage is not "not the owner's" (Chat stays quiet for two minutes on no_robot, 20 s on
 * robot_unavailable).
 */
async function ownerOwns(channel, robotId) {
    if (!embed.validRobotId(robotId)) return false;
    const bot = require('./bot-client');
    let subject;
    try { subject = await require('../auth/identity-sync').subjectOf(channel.user_id); }
    catch (err) { throw new bot.BotUnavailable(`subject lookup failed: ${err && err.message}`); }
    if (!subject) return false;
    let robots;
    try { robots = await bot.robotsOf(subject); }
    catch (err) { throw err instanceof bot.BotUnavailable ? err : new bot.BotUnavailable(String(err && err.message)); }
    return Array.isArray(robots) && robots.some((r) => r && r.id === robotId);
}

/** → the robot id, or null when there is none to send to; throws BotUnavailable when a lookup it needs failed. */
async function streamRobotFor(channel, streamId) {
    if (!channel) return null;
    if (!perStreamEnabled() || streamId === undefined || streamId === null || streamId === '') return chatRobotFor(channel);
    const id = Number(streamId);
    if (!Number.isSafeInteger(id) || id <= 0) return null;
    let row = null;
    try {
        row = await db.get(`
            SELECT ms.bot_attach FROM streams s
            LEFT JOIN managed_streams ms ON ms.id = s.managed_stream_id
            WHERE s.id = ? AND s.user_id = ? AND s.is_live = 1 AND COALESCE(ms.kind, 'normal') <> 'agent'
        `, [id, channel.user_id]);
    } catch (err) { throw new (require('./bot-client').BotUnavailable)(`stream lookup failed: ${err && err.message}`); }
    if (!row) return null;
    const robot = embed.robotFor(channel, row);
    if (!robot) return null;
    return await ownerOwns(channel, robot) ? robot : null;
}

async function mayTicket(channel, robotId) {
    if (!channel || !embed.validRobotId(robotId)) return false;
    if (channel.bot_robot_id === robotId) return true;
    const rows = await db.all('SELECT bot_attach FROM managed_streams WHERE user_id = ? AND bot_attach IS NOT NULL', [channel.user_id]);
    return rows.some((r) => embed.slotRobot(r) === robotId);
}

module.exports = { shownRobots, chatRobotFor, streamRobotFor, perStreamEnabled, mayTicket };
