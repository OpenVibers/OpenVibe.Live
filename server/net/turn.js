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
 *
 * A value a browser would refuse is ignored, and named once in the log. One unusable entry makes
 * a browser refuse the whole ICE list, and the plain TURN relay that still works must survive it.
 */
const crypto = require('crypto');
const config = require('../config');

const TTL_SECONDS = 3600;

/** The TURN_TLS_URL values no browser would take, so each is named once instead of on every call. */
const _refusedTurnsUrls = new Set();

/** Say once per value that cannot be used, so a silent loss of the TLS relay is not a mystery. */
function warnUnusableTurnsUrl(value, why) {
    if (_refusedTurnsUrls.has(value)) return;
    _refusedTurnsUrls.add(value);
    // A value may carry credentials in its userinfo; only the part before the @ is hidden.
    const shown = String(value).replace(/[^@\s]*@/, '***@');
    console.warn('[TURN] Ignoring TURN_TLS_URL "' + shown + '": ' + why + '.');
}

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

/** turns:host[:port][?transport=tcp] — the TURN-over-TLS sibling; '' when it is not a turns: URL a
 * browser accepts. A browser refuses one unusable entry by refusing the whole ICE list (Chromium:
 * "Failed to construct 'RTCPeerConnection': ICE server parsing failed"), which would cost every
 * caller the plain TURN relay that still works. So the unusable sibling is dropped here, and the
 * authority and the query are read the way a browser reads them. */
function normalizeTurnsUrl(raw) {
    const v = String(raw || '').trim();
    const m = /^(turns):(?:\/\/)?([^/?#@\s]+)([?][^#\s]*)?$/i.exec(v);
    if (!m) return '';
    const authority = m[2];
    const query = m[3] || '';
    if (!isUsableTurnAuthority(authority) || !isUsableTurnQuery(query)) return '';
    // Firefox refuses an upper-case transport (?transport=TCP) and with it the whole list, where Chromium
    // takes it: the value goes out in lower case, the one form every browser takes.
    return 'turns:' + authority + query.toLowerCase();
}

/** A TURN authority a browser accepts: host[:port]. Chromium refuses the whole list for a port that
 * is not a number or one outside 1-65535, for a port that is named but empty, and for anything it
 * cannot read as a host. */
function isUsableTurnAuthority(authority) {
    let host = authority;
    let port = null;
    if (authority.startsWith('[')) {
        const end = authority.indexOf(']');
        if (end < 0) return false;
        host = authority.slice(0, end + 1);
        const rest = authority.slice(end + 1);
        if (rest) {
            if (!rest.startsWith(':')) return false;
            port = rest.slice(1);
        }
        if (!/^\[[0-9A-Fa-f:.]*:[0-9A-Fa-f:.]*\]$/.test(host)) return false;   // an address, not a name
    } else {
        const colon = authority.lastIndexOf(':');
        if (colon >= 0) { host = authority.slice(0, colon); port = authority.slice(colon + 1); }
        if (host.includes(':')) return false;   // two colons: not a host a browser can read
    }
    if (!host) return false;
    if (port === null) return true;
    if (!/^\d{1,6}$/.test(port)) return false;
    const number = Number(port);
    return number >= 1 && number <= 65535;
}

/** A TURN URL may carry one transport parameter. Chromium refuses any other key, a repeated
 * transport or an empty value ("is not a valid stun or turn URL"), and it reads the key and the
 * value with different care: the key is exact, the value is not (Firefox's value is exact: see
 * normalizeTurnsUrl). */
function isUsableTurnQuery(query) {
    if (!query) return true;
    const m = /^([^=]+)=(.*)$/.exec(query.replace(/^\?/, ''));
    if (!m || m[1] !== 'transport') return false;
    return /^(tcp|udp)$/i.test(m[2]);
}

/** [{ urls, username, credential }] for a TURN URL, or [] when it cannot be authenticated. A `turn:` URL gets
 * its UDP entry and a TCP fallback; one that already names transport=tcp (including a `turns:` TLS address such as
 * turns:turn.openvibe.live:443?transport=tcp) is left as the single primary entry, with no duplicate transport parameter.
 * A valid optional TURNS sibling follows the plain entries; it never duplicates a TLS primary. */
function turnEntries(url, tag, tlsUrl = process.env.TURN_TLS_URL) {
    if (!url) return [];
    const creds = turnCredentials(tag);
    if (!creds) return [];
    const split = url.indexOf('?');
    const base = split < 0 ? url : url.slice(0, split);
    const query = new URLSearchParams(split < 0 ? '' : url.slice(split + 1));
    const configuredTcp = query.getAll('transport').length === 1 && query.get('transport').toLowerCase() === 'tcp';
    query.set('transport', 'tcp');
    const tcp = `${base}?${query}`;
    // The configured URL is handed out as written, except for its transport value: Firefox refuses an upper-case
    // one (?transport=TCP or UDP) and with it the whole list, where Chromium takes it (see normalizeTurnsUrl).
    const primary = url.replace(/([?&]transport=)(tcp|udp)(?=[&#]|$)/gi, (m, key, value) => key + value.toLowerCase());
    const urls = configuredTcp ? [primary] : [primary, tcp];
    const tlsValue = String(tlsUrl || '').trim();
    const tls = normalizeTurnsUrl(tlsValue);
    if (!tls && tlsValue) {
        warnUnusableTurnsUrl(tlsValue, /^turns:/i.test(tlsValue)
            ? 'a browser refuses that ICE URL, and one unusable entry makes it refuse the whole relay list'
            : 'it is not a turns: URL');
    }
    if (tls && !/^turns:/i.test(url)) urls.push(tls);
    return urls.map((url) => ({ urls: url, username: creds.username, credential: creds.credential }));
}

module.exports = { turnCredentials, turnEntries, normalizeTurnsUrl, TTL_SECONDS };
