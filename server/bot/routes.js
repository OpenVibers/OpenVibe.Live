/**
 * Binding a channel to an OpenVibe.Bot robot (roadmap T15 R9), mounted under /api/streams.
 *
 *   PUT  /api/streams/channel/:username/bot         { robot_id: 'rob_…' | null }  — the channel owner only
 *   POST /api/streams/channel/:username/bot/ticket  { robot_id }  — any signed-in viewer: a Drive ticket for the
 *        channel's robot, asked by its panel framed on the page (public/js/bot-embed.js listen), so a viewer signed in
 *        here drives with no popup or second sign-in on openvibe.bot. Bot decides who may (a member, or anyone on a
 *        robot that takes turns): a refusal answers 403 with its words.
 *
 * With LIVE_BOT_EMBED off the routes answer 404 as if they did not exist. Binding a robot asks Bot whether the
 * channel owner owns or runs it (server/bot/may-bind.js): 403 otherwise. The robot owner's embed_public toggle there
 * decides what the embed shows (server/bot/embed.js).
 */
'use strict';

const express = require('express');
const db = require('../db/database');
const { requireAuth } = require('../auth/auth');
const embed = require('./embed');

const router = express.Router();

const notFound = (res) => res.status(404).json({ error: 'Not found' });

router.put('/channel/:username/bot', (req, res, next) => (embed.enabled() ? next() : notFound(res)), requireAuth, async (req, res) => {
    try {
        const channel = await db.getChannelByUsername(req.params.username);
        if (!channel) return res.status(404).json({ error: 'Channel not found' });
        // Owner only: channel moderators and staff do not choose which robot a channel shows.
        if (Number(req.user.id) !== Number(channel.user_id)) {
            return res.status(403).json({ error: 'Only the channel owner can bind a robot' });
        }
        const body = req.body || {};
        const hasRobot = Object.prototype.hasOwnProperty.call(body, 'robot_id');
        const hasMode = Object.prototype.hasOwnProperty.call(body, 'controls_mode');
        if (!hasRobot && !hasMode) return res.status(400).json({ error: 'send robot_id, controls_mode, or both' });
        let robotId = channel.bot_robot_id || null;
        if (hasRobot) {
            const raw = body.robot_id;
            if (raw === null || raw === '') robotId = null;
            else if (embed.validRobotId(raw)) robotId = raw;
            else return res.status(400).json({ error: 'robot_id must be a Bot robot id (rob_…) or null' });
        }
        let mode = embed.controlMode(channel.bot_controls_mode);
        if (hasMode) {
            if (!embed.CONTROL_MODES.includes(body.controls_mode)) {
                return res.status(400).json({ error: "controls_mode must be 'overlay', 'compact' or 'panel'" });
            }
            mode = body.controls_mode;
        }
        if (hasRobot && robotId) {
            const no = await require('./may-bind').refusal(channel.user_id, robotId);
            if (no) return res.status(no.status).json({ error: no.error });
        }
        const patch = {};
        if (hasRobot) patch.bot_robot_id = robotId;
        if (hasMode) patch.bot_controls_mode = mode;
        await db.updateChannel(channel.user_id, patch);
        // A relayed !word on the channel's streams that follow its robot plays the new one (or none) from now on.
        if (hasRobot) require('../integrations/chat-relay-service').forgetStageRobots({ userId: channel.user_id });
        res.json({ ok: true, bot_embed: embed.channelEmbed({ bot_robot_id: robotId, bot_controls_mode: mode }) });
    } catch (err) {
        console.error('[BotEmbed] Bind error:', err.message);
        res.status(500).json({ error: 'Failed to bind robot' });
    }
});

// What Bot's refusal means, said to the viewer in the panel (Bot's codes, OpenVibe.Bot docs/protocol.md §3).
const TICKET_REFUSALS = {
    'bot.not_an_operator': 'The robot\'s owner decides who may drive it.',
    'bot.robot_not_found': 'This channel\'s robot no longer exists.',
};

router.post('/channel/:username/bot/ticket', (req, res, next) => (embed.enabled() ? next() : notFound(res)), requireAuth, async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    try {
        const channel = await db.getChannelByUsername(req.params.username);
        // Only a robot this channel shows (its own, or one of its slots' since 12-12): the page cannot ask Live for tickets
        // to other robots.
        const robotId = req.body && embed.validRobotId(req.body.robot_id) ? req.body.robot_id : null;
        if (!robotId || !channel || !await require('./slot-robots').mayTicket(channel, robotId)) return res.status(404).json({ error: 'This channel shows no such robot' });
        const subject = await require('../auth/identity-sync').subjectOf(req.user.id);
        if (!subject) return res.status(409).json({ error: 'Sign in again on OpenVibe.Live to drive the robot.' });
        const bot = require('./bot-client');
        try {
            const t = await bot.controlTicket(robotId, subject);
            return res.json({ ticket: t.ticket, robot_id: robotId, role: t.role || null, expires_in: t.expires_in || null });
        } catch (err) {
            if (err instanceof bot.BotRefusal) {
                return res.status(403).json({ error: TICKET_REFUSALS[err.code] || 'You cannot drive this robot from here.', code: err.code });
            }
            return res.status(503).json({ error: 'The robot service did not answer. Try again in a moment.' });
        }
    } catch (err) {
        console.error('[BotEmbed] Ticket error:', err.message);
        res.status(500).json({ error: 'Could not ask for the controls' });
    }
});

module.exports = router;
