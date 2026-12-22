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
 *                           watches (plan card 84): a live stream of this channel sends to the robot its slot shows, or
 *                           to none when it shows none, never to another stream's; no stream, an ended one, another
 *                           channel's or an agent stream: chatRobotFor's answer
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

async function streamRobotFor(channel, streamId) {
    if (!channel) return null;
    const id = Number(streamId);
    if (Number.isSafeInteger(id) && id > 0) {
        let row = null;
        try {
            row = await db.get(`
                SELECT ms.bot_attach FROM streams s
                LEFT JOIN managed_streams ms ON ms.id = s.managed_stream_id
                WHERE s.id = ? AND s.user_id = ? AND s.is_live = 1 AND COALESCE(ms.kind, 'normal') <> 'agent'
            `, [id, channel.user_id]);
        } catch { row = null; }
        if (row) return embed.robotFor(channel, row);
    }
    return chatRobotFor(channel);
}

async function mayTicket(channel, robotId) {
    if (!channel || !embed.validRobotId(robotId)) return false;
    if (channel.bot_robot_id === robotId) return true;
    const rows = await db.all('SELECT bot_attach FROM managed_streams WHERE user_id = ? AND bot_attach IS NOT NULL', [channel.user_id]);
    return rows.some((r) => embed.slotRobot(r) === robotId);
}

module.exports = { shownRobots, chatRobotFor, streamRobotFor, mayTicket };
