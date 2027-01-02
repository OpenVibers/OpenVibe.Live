'use strict';
/**
 * Does the sender of a relayed line own the outside room it was typed in? A streamer takes their channel out of the
 * public logs by typing a log code (ov-claim-…, ov-room-…, handed out by OpenVibe.Chat) in their own room; Chat needs
 * to know the code came from the room's owner, and only Live hears the platform. So a line holding a code is sent with
 * `owns_channel: true` when the message itself says its sender owns the room. Anything else (not the owner, unknown)
 * is null: the field is left out, never false, and the line goes on as it would have. A line without a code is not
 * looked at.
 *
 * - Twitch and Kick: the platform's broadcaster badge on the message, else the sender's login is the channel's login
 *   (case folded). A display name never counts.
 * - YouTube: only the owner badge on the message.
 */
const CODE_RE = /\bov-(?:claim|room)-[a-z2-9]{4}\b/i;

function hasCode(text) { return typeof text === 'string' && CODE_RE.test(text); }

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

module.exports = { CODE_RE, hasCode, relayOwnsRoom };
