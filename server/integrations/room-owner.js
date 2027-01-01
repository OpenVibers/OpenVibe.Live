'use strict';
/**
 * Does the sender of a relayed line own the outside room it was typed in? A streamer takes their channel out of the
 * public logs by typing a log code (ov-claim-…, ov-room-…, handed out by OpenVibe.Chat) in their own room; Chat needs
 * to know the code came from the room's owner, and only Live hears the platform. So a line holding a code is sent with
 * `owns_channel: true` when the platform itself says its sender owns the room. Anything else (not the owner, unknown,
 * an error, a timeout) is null: the field is left out, never false, and the line goes on as it would have. A line
 * without a code is not looked at.
 *
 * - RobotStreamer: the room is the robot. Its page data (robot_page_load, about 870 KB) names the owner. Asked only for
 *   a code, one call at a time per robot, kept five minutes, at most ten calls an hour per robot and five a minute over all robots, through the service's
 *   own fetch (and its outbound cap), and only an answer about this very robot id counts. The sender's account id is
 *   compared when the chat frame carries one, else the exact name, folded only in case.
 * - Twitch and Kick: the platform's broadcaster badge on the message, else the sender's login is the channel's login
 *   (case folded). A display name never counts.
 * - YouTube: only the owner badge on the message.
 */
const CODE_RE = /\bov-(?:claim|room)-[a-z2-9]{4}\b/i;
const WAIT_MS = 5000;
const KEEP_MS = 5 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;
const CALLS_PER_HOUR = 10;
// RobotStreamer's robot_page_load bucket (rs-outbound-cap.js) is 30 a minute for every caller: going live, saving a
// robot, viewer counts, control addresses. The log listener hears every robot, so code-shaped lines typed at many
// robots must not empty it: owner lookups take at most five of those calls a minute, across all robots.
const MINUTE_MS = 60 * 1000;
const CALLS_PER_MINUTE = 5;
const MAX_ROBOTS = 1000;
const ROBOT_ID = /^[1-9]\d{0,11}$/;

const robots = new Map();   // robot id → { owner, at, pending, calls }
const recent = [];          // when the last owner lookups (any robot) went out
let waitMs = WAIT_MS;

function hasCode(text) { return typeof text === 'string' && CODE_RE.test(text); }

/** The owner the page data names, only when it is about `robotId`; null otherwise. */
function pageOwner(page, robotId) {
    if (!page || typeof page !== 'object' || page.error) return null;
    if (Object.hasOwn(page, 'status') && page.status !== true && page.status !== 'ok') return null;
    const t = page.title_data;
    if (!t || typeof t !== 'object') return null;
    const about = t.robot_id ?? page.robot_id;
    if (about == null || String(about) !== robotId) return null;
    const id = t.owner_id == null ? '' : String(t.owner_id).trim();
    const name = typeof t.owner_name === 'string' ? t.owner_name : '';
    return id || name ? { id, name } : null;
}

function robotEntry(robotId) {
    let r = robots.get(robotId);
    if (!r) {
        if (robots.size >= MAX_ROBOTS) robots.delete(robots.keys().next().value);
        r = { owner: null, at: 0, pending: null, calls: [] };
        robots.set(robotId, r);
    }
    return r;
}

/** The robot's owner { id, name } from its page data (cached, single-flight, capped), or null. */
function robotOwner(robotId, token, load) {
    const now = Date.now();
    const r = robotEntry(robotId);
    if (r.at && now - r.at < KEEP_MS) return Promise.resolve(r.owner);
    if (r.pending) return r.pending;
    r.calls = r.calls.filter((t) => now - t < HOUR_MS);
    if (r.calls.length >= CALLS_PER_HOUR) return Promise.resolve(null);
    while (recent.length && now - recent[0] >= MINUTE_MS) recent.shift();
    if (recent.length >= CALLS_PER_MINUTE) return Promise.resolve(null);
    recent.push(now);
    r.calls.push(now);
    r.pending = Promise.resolve()
        .then(() => load(token, robotId, { signal: AbortSignal.timeout(waitMs) }))
        // Only an answer that names this robot's owner is kept; a refusal or an unreadable page is asked again later.
        .then((page) => { const found = pageOwner(page, robotId); if (found) { r.owner = found; r.at = Date.now(); } return found; }, () => null)
        .finally(() => { r.pending = null; });
    return r.pending;
}

function within(promise, ms) {
    let timer;
    const late = new Promise((resolve) => { timer = setTimeout(resolve, ms, null); if (timer.unref) timer.unref(); });
    return Promise.race([promise.catch(() => null), late]).finally(() => clearTimeout(timer));
}

/**
 * RobotStreamer: true when the sender owns the robot the line was typed at, else null (in at most five seconds).
 * load(token, robotId, { signal }) is the service's robotPageLoad.
 */
async function rsOwnsRoom({ robotId, senderId = null, senderName = null, text, token = null, load } = {}) {
    const id = robotId == null ? '' : String(robotId);
    if (!hasCode(text) || !ROBOT_ID.test(id) || typeof load !== 'function') return null;
    const owner = await within(robotOwner(id, token, load), waitMs);
    if (!owner) return null;
    const sid = senderId == null ? '' : String(senderId).trim();
    if (sid) return owner.id !== '' && sid === owner.id ? true : null;
    return owner.name !== '' && typeof senderName === 'string' && senderName.toLowerCase() === owner.name.toLowerCase() ? true : null;
}

/**
 * Twitch, Kick, YouTube: what the message itself says. facts: { badge } (the platform's broadcaster or owner badge),
 * { login } (the sender's login, never a display name). True or null.
 */
function relayOwnsRoom(platform, channelLogin, facts, text) {
    if (!hasCode(text) || !facts || typeof facts !== 'object') return null;
    if (facts.badge === true) return true;
    if (platform !== 'twitch' && platform !== 'kick') return null;
    const login = typeof facts.login === 'string' ? facts.login : '';
    const channel = typeof channelLogin === 'string' ? channelLogin : '';
    return login && channel && login.toLowerCase() === channel.toLowerCase() ? true : null;
}

module.exports = {
    CODE_RE, hasCode, rsOwnsRoom, relayOwnsRoom, pageOwner,
    _reset() { robots.clear(); recent.length = 0; waitMs = WAIT_MS; },
    _setWaitMs(ms) { waitMs = ms; },
};
