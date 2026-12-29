/**
 * OpenVibe.Live → OpenVibe.Bot: a channel's chat commands (!forward, !say …, relayed by OpenVibe.Chat through
 * POST /internal/chat-effects/hardware) drive the robot the channel is bound to, through Bot's own gate as the
 * viewer who typed them. Live keeps no robot code and no control socket (plan T15).
 *
 *   command(robotId, subject, { id, kind, value, ms })  → Bot's command_result ({ result, … }); a refusal throws
 *                                                         a BotRefusal with Bot's code and reason
 *   speech(robotId, subject, { id, text, audio_b64, mime, from })
 *                                                       → { result: 'sent' }: the channel's chat TTS clip for the robot's
 *                                                         speaker, for the channel's owner (Bot's POST
 *                                                         /api/v1/robots/:id/speech; Bot checks the robot is theirs)
 *   stageChat(robotId, subject, word, name)             → { handled, ok, message }: a viewer's !word on the robot's
 *                                                         stage (a poll's vote, a stage button's chat word; Bot's
 *                                                         POST /api/v1/robots/:id/stage/chat); handled false: not
 *                                                         the stage's
 *   stageRelay(robotId, { platform, name }, word)       → { handled, ok, message }: a Kick/Twitch/YouTube viewer's
 *                                                         !word through the chat relay, played as a guest player (no
 *                                                         X-OV-Subject: they have no OpenVibe account)
 *   controlTicket(robotId, subject)                     → { ticket, robot_id, role, expires_in }: a one-time Drive
 *                                                         ticket for the robot's panel framed on the channel page,
 *                                                         so a viewer signed in here drives with no popup or second
 *                                                         sign-in (Bot's POST /api/v1/robots/:id/control-ticket)
 *
 * The token is Live's client-credentials token for audience openvibe.bot (Network's grant to `live`:
 * bot.robot.control); X-OV-Subject names the viewer, so Bot's roles, queue and cooldowns apply to them.
 * In a restore drill (LIVE_DRILL) nothing is sent.
 */
'use strict';

const { createServiceTokenClient } = require('openvibe-sdk/auth');

const AUDIENCE = 'openvibe.bot';
const TIMEOUT_MS = 5000;

let tokens = null;
let lastLog = null;

function drill() { try { return require('../drill').enabled; } catch { return false; } }
const baseUrl = () => String(process.env.LIVE_BOT_INTERNAL_URL || 'http://127.0.0.1:4630').replace(/\/+$/, '');

class BotRefusal extends Error {
    constructor(code, reason, status) { super(reason || code); this.code = code; this.status = status; }
}
class BotUnavailable extends Error {}

function note(err) {
    const m = `OpenVibe.Bot: ${(err && err.message) || err}`;
    if (m === lastLog) return;
    lastLog = m;
    console.warn(`[Bot] ${m}`);
}

function serviceTokens() {
    if (tokens) return tokens;
    const clientSecret = process.env.OV_OAUTH_CLIENT_SECRET || '';
    if (!clientSecret) return null;
    const networkInternalUrl = String(process.env.OV_NETWORK_INTERNAL_URL || 'http://127.0.0.1:4000').replace(/\/+$/, '');
    tokens = createServiceTokenClient({ tokenUrl: `${networkInternalUrl}/oauth/token`, clientId: process.env.OV_OAUTH_CLIENT_ID || 'live', clientSecret, audience: AUDIENCE });
    return tokens;
}

/** POST to a robot's route as the viewer: Bot's answer, or a BotRefusal / BotUnavailable. */
async function post(robotId, route, subject, body) {
    if (drill()) throw new BotUnavailable('restore drill: nothing is sent');
    const client = serviceTokens();
    if (!client) throw new BotUnavailable('OV_OAUTH_CLIENT_SECRET is not set');
    let res;
    try {
        res = await fetch(`${baseUrl()}/api/v1/robots/${encodeURIComponent(robotId)}/${route}`, {
            method: 'POST',
            headers: { Accept: 'application/json', 'Content-Type': 'application/json', Authorization: `Bearer ${await client.getToken()}`, ...(subject ? { 'X-OV-Subject': subject } : {}) },
            body: JSON.stringify(body),
            signal: AbortSignal.timeout(TIMEOUT_MS),
        });
    } catch (err) { note(err); throw new BotUnavailable(err.message); }
    const out = await res.json().catch(() => ({}));
    if (res.status === 401) client.invalidate && client.invalidate();
    if (res.status >= 500) { note(`answered ${res.status}`); throw new BotUnavailable(`answered ${res.status}`); }
    if (!res.ok) throw new BotRefusal(out.code || `http_${res.status}`, out.detail || null, res.status);
    lastLog = null;
    return out;
}

const command = (robotId, subject, { id, kind, value, ms }) => post(robotId, 'commands', subject, { id, kind, value, ms });
const controlTicket = (robotId, subject) => post(robotId, 'control-ticket', subject, {});
const speech = (robotId, subject, { id, text, audio_b64, mime, from, skip }) => post(robotId, 'speech', subject, skip ? { skip: true } : { id, text, audio_b64, mime, from });
// The robot's stage from chat (12-03): a vote, or a stage button's chat word, as the viewer.
const stageChat = (robotId, subject, word, name) => post(robotId, 'stage/chat', subject, { word, ...(name ? { name: String(name).slice(0, 40) } : {}) });
const stageRelay = (robotId, relay, word) => post(robotId, 'stage/chat', null, { word, relay: { platform: String(relay.platform || ''), name: String(relay.name || '').slice(0, 40) } });
// A robot's line, as the viewer (Bot's POST /robots/:id/queue/join|leave, 11-23): their own view of it back.
const queue = (robotId, subject, action) => post(robotId, `queue/${action === 'leave' ? 'leave' : 'join'}`, subject, {});

// The role a person holds on a robot, for the element deck's operator-only buttons. Bot answers the
// service that may control the robot (the same capability as a command); a miss or an unreachable Bot is
// "no role", because the command itself still asks Bot and Bot decides. Cached 30 seconds per person.
const ROLE_TTL_MS = 30 * 1000;
const _roles = new Map();

async function role(robotId, subject) {
    if (!robotId || !subject) return null;
    const key = `${robotId}|${subject}`;
    const hit = _roles.get(key);
    if (hit && Date.now() - hit.at < ROLE_TTL_MS) return hit.role;
    try { return await roleNow(robotId, subject); } catch { return null; }
}

/**
 * The role a person holds on a robot, asked of Bot now (no cache): 'owner' | 'mod' | 'operator' | 'viewer' | null (none,
 * or no such robot). A lookup that failed (Bot unreachable, refusing Live, not configured, a drill) throws
 * BotUnavailable: it is never read as "no role" nor as "allowed".
 */
async function roleNow(robotId, subject) {
    if (!robotId || !subject) return null;
    if (drill()) throw new BotUnavailable('restore drill: nothing is sent');
    const tokens = serviceTokens();
    if (!tokens) throw new BotUnavailable('OV_OAUTH_CLIENT_SECRET is not set');
    let res;
    try {
        res = await fetch(`${baseUrl()}/api/v1/robots/${encodeURIComponent(robotId)}/role?subject=${encodeURIComponent(subject)}`, {
            headers: { Accept: 'application/json', Authorization: `Bearer ${await tokens.getToken()}` },
            signal: AbortSignal.timeout(TIMEOUT_MS),
        });
    } catch (err) { note(err); throw new BotUnavailable(err.message); }
    if (res.status === 401) { tokens.invalidate && tokens.invalidate(); }
    const out = await res.json().catch(() => null);
    let value;
    if (res.status === 404) value = null; // bot.robot_not_found: nobody holds a role on it
    else if (!res.ok || !out || typeof out !== 'object' || !('role' in out)) throw new BotUnavailable(`answered ${res.status}`);
    else value = typeof out.role === 'string' ? out.role : null;
    _roles.set(`${robotId}|${subject}`, { role: value, at: Date.now() });
    if (_roles.size > 5000) _roles.clear();
    return value;
}

// The roles that may put a robot on a channel or a stream, and whose channel's agent stream ending stops it: its
// owner, and the people the owner lets run it (Bot's GRANT_ROLES). A viewer or a stranger may not.
const RUNS_ROBOT = new Set(['owner', 'mod', 'operator']);

/** Whether this person owns or operates the robot, asked now. Throws BotUnavailable when Bot cannot say. */
async function runsRobot(robotId, subject) {
    return RUNS_ROBOT.has(await roleNow(robotId, subject));
}

/**
 * A person's own robots (Go live's "Robot on this stream", 12-12): Bot's GET /api/v1/robots?owner=<subject> with Live's
 * token (Network grant bot.robot.read). → [{ id, name, online }]; Bot unreachable, refusing or answering
 * something other than a list throws BotUnavailable.
 */
async function robotsOf(subject) {
    if (!subject) return [];
    if (drill()) throw new BotUnavailable('restore drill: nothing is sent');
    const tokens = serviceTokens();
    if (!tokens) throw new BotUnavailable('OV_OAUTH_CLIENT_SECRET is not set');
    let res;
    try {
        res = await fetch(`${baseUrl()}/api/v1/robots?owner=${encodeURIComponent(subject)}`, {
            headers: { Accept: 'application/json', Authorization: `Bearer ${await tokens.getToken()}` },
            signal: AbortSignal.timeout(TIMEOUT_MS),
        });
    } catch (err) { note(err); throw new BotUnavailable(err.message); }
    if (res.status === 401) { tokens.invalidate && tokens.invalidate(); }
    if (!res.ok) throw new BotUnavailable(`answered ${res.status}`);
    // An answer that is not Bot's list (a proxy's page, a cut body) is not "no robots": a caller must hear that Bot
    // did not answer (Go live's picker shows Bot as unreachable).
    const out = await res.json().catch(() => null);
    if (!out || !Array.isArray(out.robots)) throw new BotUnavailable('answered something other than a robot list');
    return out.robots.filter((r) => r && typeof r.id === 'string')
        .map((r) => ({ id: r.id, name: typeof r.name === 'string' ? r.name.slice(0, 80) : null, online: !!(r.online || r.connected) }));
}

module.exports = { command, controlTicket, speech, queue, stageChat, stageRelay, role, roleNow, runsRobot, robotsOf, BotRefusal, BotUnavailable, AUDIENCE, _resetRoles: () => _roles.clear() };
