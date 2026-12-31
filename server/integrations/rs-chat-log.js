'use strict';
/**
 * The always-on RobotStreamer chat log (the owner, 12-19: "all RS chat messages are logged and available via the
 * public chat log system … Not just RS chat messages to channels that are being restreamed to … log them even if the
 * relay user is banned or blocked"). One connection to RobotStreamer's chat service with an integration's own
 * credentials (the owner's account by default; RS_CHAT_LOG_USER names another), reconnecting with backoff. Every chat
 * frame it receives, from any robot and any sender, goes to Chat's relay_log with the robot as its channel. The
 * per-stream bridges (robotstreamer-service.js) still mirror their robot's chat into OpenVibe rooms and log too; Chat
 * folds the same message seen twice. Off in tests, under LIVE_DRILL and with RS_CHAT_LOG=0. A line holding a log
 * code waits (five seconds at most) for room-owner.js to say whether its sender owns the robot; every other line is
 * logged at once.
 */
const WebSocket = require('ws');
const db = require('../db/database');
const drill = require('../drill');
const { logRelay } = require('../chat/relay-log');
const roomOwner = require('./room-owner');

const RS_ORIGIN = 'https://robotstreamer.com';
const SKIP_TYPES = new Set(['history', 'privileges', 'your_info', 'RS_PING']);
const state = { ws: null, timer: null, delay: 5000, stopped: true, failures: 0, received: 0, robots: new Set(), connectedAt: null, lastError: null, token: null };

async function credentials() {
    const name = process.env.RS_CHAT_LOG_USER || process.env.OWNER_USERNAME || 'alex';
    const user = await db.get('SELECT id FROM users WHERE lower(username) = lower(?)', [name]);
    if (!user) return null;
    return (await db.get(`SELECT user_id, managed_stream_id, token, robot_id, owner_id, chat_url FROM robotstreamer_integrations
        WHERE user_id = ? AND token IS NOT NULL AND chat_url IS NOT NULL ORDER BY updated_at DESC NULLS LAST LIMIT 1`, [user.id])) || null;
}

/** One frame from RobotStreamer's chat service → the log (or nothing, for protocol and system frames). */
function frame(raw) {
    let d;
    try { d = JSON.parse(raw.toString()); } catch { return null; }
    if (!d || SKIP_TYPES.has(d.type) || d.message === undefined || d.message === null) return null;
    const text = String(d.message);
    if (!text.trim() || /^\s*\{.*\}\s*$/.test(text)) return null;   // RS protocol/meta messages
    const username = String(d.username || '').trim();
    if (!username || username === '[RS BOT]') return null;
    const entry = { platform: 'rs', channel: d.robot_id ? String(d.robot_id) : null, channelName: d.stream_name ? String(d.stream_name) : null,
        username, message: text, avatarUrl: d.avatar || null, sentAt: new Date().toISOString() };
    state.received++;
    if (entry.channel) state.robots.add(entry.channel);
    if (!roomOwner.hasCode(text)) { logRelay(entry); return entry; }
    roomOwner.rsOwnsRoom({ robotId: entry.channel, senderId: d.user_id, senderName: d.username, text, token: state.token,
        load: (...a) => require('./robotstreamer-service').robotPageLoad(...a) })
        .catch(() => null)
        .then((owns) => logRelay(owns === true ? { ...entry, ownsChannel: true } : entry));
    return entry;
}

function schedule() {
    if (state.stopped) return;
    clearTimeout(state.timer);
    state.timer = setTimeout(connect, state.delay);
    if (typeof state.timer.unref === 'function') state.timer.unref();
    state.delay = Math.min(state.delay * 2, 5 * 60_000);
}

async function connect() {
    if (state.stopped) return;
    let integ;
    try { integ = await credentials(); } catch (err) { state.lastError = err.message; return schedule(); }
    if (!integ) { state.lastError = 'no RobotStreamer integration with a chat address'; return schedule(); }
    // after three failed connections the chat address may have moved: ask RobotStreamer again for this slot
    if (state.failures >= 3 && integ.managed_stream_id) {
        try { integ = (await require('./robotstreamer-service').refreshIntegration(integ.user_id, integ.managed_stream_id)) || integ; } catch { /* keep the old address */ }
    }
    let ws;
    try { ws = new WebSocket(integ.chat_url, { headers: { Origin: RS_ORIGIN } }); } catch (err) { state.failures++; state.lastError = err.message; return schedule(); }
    state.ws = ws;
    state.token = integ.token;
    ws.on('open', () => {
        state.delay = 5000; state.failures = 0; state.connectedAt = new Date().toISOString();
        ws.send(JSON.stringify({ type: 'connect', message: 'joined', token: integ.token, robot_id: integ.robot_id, owner_id: integ.owner_id }));
        console.log('[RS log] connected to RobotStreamer chat');
    });
    ws.on('message', frame);
    ws.on('error', (err) => { state.lastError = err.message; });
    ws.on('close', () => {
        if (state.ws === ws) state.ws = null;
        if (state.stopped) return;
        state.failures++;
        console.log(`[RS log] disconnected after ${state.received} messages from ${state.robots.size} robots; reconnecting`);
        schedule();
    });
}

function start() {
    if (process.env.NODE_ENV === 'test' || drill.enabled || process.env.RS_CHAT_LOG === '0' || !state.stopped) return false;
    state.stopped = false;
    connect().catch((err) => { state.lastError = err.message; schedule(); });
    return true;
}

function stop() {
    state.stopped = true;
    clearTimeout(state.timer);
    if (state.ws) { try { state.ws.close(1000); } catch { /* closing anyway */ } state.ws = null; }
}

function status() {
    return { running: !state.stopped, connected: !!(state.ws && state.ws.readyState === WebSocket.OPEN), connectedAt: state.connectedAt,
        received: state.received, robots: state.robots.size, lastError: state.lastError };
}

module.exports = { start, stop, status, _frame: frame };
