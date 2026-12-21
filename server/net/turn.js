'use strict';
/**
 * TURN credentials for ICE server lists (voice channels, SFU viewers and broadcasters).
 *
 * With TURN_AUTH_SECRET set — coturn running `use-auth-secret` with the same `static-auth-secret` —
 * every list carries a credential that expires (TURN REST API: username `<expiry>:<tag>`, credential
 * HMAC-SHA1 of the username, base64). Without it the static TURN_USERNAME/TURN_CREDENTIAL pair is
 * used, and nothing is emitted for a turn: URL that has no credentials at all (the browser refuses
 * such an entry outright).
 */
const crypto = require('crypto');
const config = require('../config');

const TTL_SECONDS = 3600;

function turnCredentials(tag = 'anon') {
    // A restore-drill instance (LIVE_DRILL) hands out no credential for production's TURN server.
    if (require('../drill').enabled) return null;
    const secret = String(process.env.TURN_AUTH_SECRET || '').trim();
    if (secret) {
        const username = `${Math.floor(Date.now() / 1000) + TTL_SECONDS}:${String(tag).replace(/[^A-Za-z0-9_-]/g, '')}`;
        const credential = crypto.createHmac('sha1', secret).update(username).digest('base64');
        return { username, credential, ephemeral: true };
    }
    const { username, credential } = config.turn || {};
    if (username && credential) return { username, credential, ephemeral: false };
    return null;
}

/** [{ urls, username, credential }] for a TURN URL, or [] when it cannot be authenticated. A `turn:` URL gets
 * its UDP entry and a TCP fallback; one that already names transport=tcp (including a `turns:` TLS address such as
 * turns:turn.openvibe.live:443?transport=tcp) is left as the single entry, with no duplicate transport parameter. */
function turnEntries(url, tag) {
    if (!url) return [];
    const creds = turnCredentials(tag);
    if (!creds) return [];
    const split = url.indexOf('?');
    const base = split < 0 ? url : url.slice(0, split);
    const query = new URLSearchParams(split < 0 ? '' : url.slice(split + 1));
    const configuredTcp = query.getAll('transport').length === 1 && query.get('transport').toLowerCase() === 'tcp';
    query.set('transport', 'tcp');
    const tcp = `${base}?${query}`;
    return (configuredTcp ? [url] : [url, tcp]).map((urls) => ({ urls, username: creds.username, credential: creds.credential }));
}

module.exports = { turnCredentials, turnEntries, TTL_SECONDS };
