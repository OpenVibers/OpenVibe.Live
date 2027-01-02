'use strict';
/**
 * Every public message sent on an outside platform is logged where it was sent (Chat's relay_log, read by the public
 * chat log), whoever sent it: the owner, 12-19, "log them even if the relay user is banned or blocked globally or in a
 * stream, we still should have their chats logged anywhere they sent them publicly". Hidden or banned only keeps the
 * line out of OpenVibe's live rooms. Fire and forget: a relay never waits on the log, and a Chat outage never drops a
 * relayed line from the room. `ownsChannel: true` (integrations/room-owner.js: a log code typed by the room's owner)
 * adds `owns_channel: true`; anything else leaves the field out.
 */
const delivery = require('./chat-delivery');

// A platform's own message identifier is opaque text, not a person's id or a locally made key.
// Preserve its spelling; an absent or unusable value never produces an invented ref.
function nativeMessageId(value) {
    if (Number.isSafeInteger(value) && value > 0) value = String(value);
    return typeof value === 'string' && value.length > 0 && value.length <= 512 && !/\s|[\x00-\x1f\x7f]/.test(value) ? value : undefined;
}

function logRelay({ platform, channel = null, channelName = null, username, message, avatarUrl = null, sentAt = null, streamId = null, hidden = false, ownsChannel = null, platformMessageId = null } = {}) {
    if (!platform || !username || message == null || !String(message).trim()) return;
    try {
        const fields = {
            platform: String(platform), channel: channel == null ? undefined : String(channel), channel_name: channelName || undefined,
            username: String(username), message: String(message), avatar_url: avatarUrl || undefined,
            sent_at: sentAt || new Date().toISOString(), stream_id: streamId == null ? undefined : streamId, hidden: !!hidden,
            owns_channel: ownsChannel === true ? true : undefined, platform_message_id: nativeMessageId(platformMessageId),
        };
        Object.keys(fields).forEach((k) => { if (fields[k] === undefined) delete fields[k]; });
        const p = delivery.moderate('relay-log', fields);
        if (p && typeof p.catch === 'function') p.catch(() => {});
    } catch { /* the log never breaks a relay */ }
}

module.exports = { logRelay };
