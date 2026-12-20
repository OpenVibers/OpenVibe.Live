'use strict';
/**
 * TURN credentials for ICE server lists (voice channels, SFU viewers and broadcasters).
 *
 * With TURN_AUTH_SECRET set — coturn running `use-auth-secret` with the same `static-auth-secret` —
 * every list carries a credential that expires (TURN REST API: username `<expiry>:<tag>`, credential
 * HMAC-SHA1 of the username, base64). Without it the static TURN_USERNAME/TURN_CREDENTIAL pair is
 * used, and nothing is emitted for a turn: URL that has no credentials at all (the browser refuses
 * such an entry outright).
 *
 * TURN_TLS_URL names the same relay over TLS (a turns: URL). Networks that block the plain TURN
 * port often still allow TLS, so that entry keeps a relay-only call possible there. It joins the
 * list next to the plain TURN one, with the same credential, and never replaces it.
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

/** turns:host[:port][?query] — the TURN-over-TLS sibling; '' when it is not a usable turns: URL. */
function normalizeTurnsUrl(raw) {
    const v = String(raw || '').trim();
    const m = /^(turns):(?:\/\/)?([^/?#@\s]+)([?][^#\s]*)?$/i.exec(v);
    if (!m) return '';
    return m[1].toLowerCase() + ':' + m[2] + (m[3] || '');
}

/** [{ urls, username, credential }] for a TURN URL (udp + tcp) and its TLS sibling, or [] when it cannot be authenticated. */
function turnEntries(url, tag, tlsUrl = process.env.TURN_TLS_URL) {
    if (!url) return [];
    const creds = turnCredentials(tag);
    if (!creds) return [];
    const tcp = url.includes('?') ? `${url}&transport=tcp` : `${url}?transport=tcp`;
    const entries = [{ urls: url, username: creds.username, credential: creds.credential }, { urls: tcp, username: creds.username, credential: creds.credential }];
    // The same relay over TLS, when one is configured: a turns: URL, never a turn: one.
    const tls = normalizeTurnsUrl(tlsUrl);
    if (tls && !/^turns:/i.test(url)) entries.push({ urls: tls, username: creds.username, credential: creds.credential });
    return entries;
}

module.exports = { turnCredentials, turnEntries, normalizeTurnsUrl, TTL_SECONDS };
