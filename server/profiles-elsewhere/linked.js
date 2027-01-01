'use strict';
/**
 * What the Twitch, YouTube and Kick files share: the slot's linked account (restream_destinations.connection_id →
 * platform_connections) with a token refreshed the way platform-oauth.js refreshes it, the scopes it was given, and
 * the plain-word text rules each of them states in its documentation.
 */
const oauth = () => require('../integrations/platform-oauth');

/** The slot's linked account on that site, or null. The token is not enumerable: it is in no answer and no log line. */
async function linkedConnection(platform, userId, slotId) {
    const db = require('../db/database');
    // The person's own store: Live's rows, or what the Restream tab saved for a person on OpenRestream.
    const store = await require('../openre/destinations').forUser(userId);
    const dest = (await store.forSlot(userId, slotId) || [])
        .find(d => d.platform === platform && d.connection_id != null);
    if (!dest) return null;
    const conn = await db.getPlatformConnectionById(dest.connection_id);
    if (!conn || Number(conn.user_id) !== Number(userId) || conn.platform !== platform) return null;
    const token = await oauth().getValidAccessToken(conn);
    if (!token) return null;
    // user_id: whose kept versions these are (index.js pageOf).
    const out = { platform, id: conn.id, user_id: Number(conn.user_id), platform_user_id: String(conn.platform_user_id || ''), scope: String(conn.scope || ''), destination_id: dest.id };
    Object.defineProperty(out, 'token', { value: token, enumerable: false });
    return out;
}

const hasScope = (connection, scope) => !scope || String(connection?.scope || '').split(/[\s,]+/).includes(scope);

/** The site's own words from a getJson/sendJson error, without the address and status in front. */
const siteWords = (err) => String(err?.message || err || '').replace(/^\S+ returned \d{3}:\s*/, '').trim() || 'It was refused.';

/** Problems with a text by the rules a site documents: { max, oneLine, noAngles, empty }, said with `site` and `what`. */
function textProblems(value, { site, what, max, oneLine, noAngles, empty }) {
    if (typeof value !== 'string') return [{ at: 0, words: 'This must be text.' }];
    const out = [];
    const len = [...value].length;
    if (empty === false && !value.trim()) out.push({ at: 0, words: `The ${what} cannot be empty.` });
    if (max && len > max) out.push({ at: max, words: `The ${what} is ${len} characters; ${site} takes at most ${max}. Take out ${len - max}.` });
    const nl = value.search(/[\r\n]/);
    if (oneLine && nl >= 0) out.push({ at: nl, words: `${site} takes the ${what} as one line. Take out the line break.` });
    const angle = value.search(/[<>]/);
    if (noAngles && angle >= 0) out.push({ at: angle, words: `${site} does not take < or > in the ${what}. Leave them out.` });
    return out.sort((a, b) => a.at - b.at);
}

const sameText = (a, b) => String(a ?? '') === String(b ?? '');
const sameName = (a, b) => String(a ?? '').trim().toLowerCase() === String(b ?? '').trim().toLowerCase();

module.exports = { linkedConnection, hasScope, siteWords, textProblems, sameText, sameName };
