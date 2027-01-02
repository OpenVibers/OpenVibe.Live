'use strict';
/**
 * A JSMPEG picture's view ticket: what lets a stream's streamer (or staff) open its relay socket when the gate would close
 * it to anyone else (a deleted hidden slot's kept session, a private agent stream's), and no slot name opens it. The
 * relay's socket is on JSMPEG_PUBLIC_URL's host, where the site's host-only ov_token cookie is not sent, so the page
 * that was let in hands the relay this instead (?ticket=, stream-player.js initJSMPEG). It names one stream and one
 * person, is signed with the server's JWT secret under its own prefix, and ends after TICKET_MS; the relay still asks
 * the gate as that person (jsmpeg-relay.js viewerRefused), so a person who lost the right loses the picture too.
 */
const crypto = require('crypto');

const TICKET_MS = 6 * 60 * 60 * 1000;   // a JSMPEG player reconnects with the same address while the page stays open

const mac = (body) => crypto.createHmac('sha256', String(require('../config').jwt?.secret || ''))
    .update(`jsmpeg-view:${body}`).digest('base64url');

function mint(streamId, userId, now = Date.now()) {
    const body = `${Number(streamId)}.${Number(userId)}.${now + TICKET_MS}`;
    return `${body}.${mac(body)}`;
}

/** The person a ticket was made for, when it is good for this stream now; otherwise null. */
function userIdFor(ticket, streamId, now = Date.now()) {
    const m = /^(\d+)\.(\d+)\.(\d+)\.([\w-]{43})$/.exec(String(ticket || ''));
    if (!m || Number(m[1]) !== Number(streamId) || !(Number(m[3]) > now)) return null;
    const want = Buffer.from(mac(`${m[1]}.${m[2]}.${m[3]}`));
    const got = Buffer.from(m[4]);
    return want.length === got.length && crypto.timingSafeEqual(want, got) ? Number(m[2]) : null;
}

/**
 * Adds endpoint.viewTicket to a live JSMPEG stream's answer for its streamer or staff, only when the gate closes its
 * picture to a signed-out viewer; that answer is then never cached. Nothing for anyone else, or when the lookup fails.
 */
async function attach(stream, req, res) {
    if (!stream || stream.protocol !== 'jsmpeg' || !stream.endpoint || !req.user) return;
    try {
        const gate = require('./stream-gate');
        const row = await require('../db/database').get(gate.STREAM_GATE_SQL, [stream.id]);
        if (!row || !gate.unlistedStreamClosed({ user: null, query: {} }, row)) return;
        if (gate.unlistedStreamClosed({ user: req.user, query: {} }, row)) return;
        stream.endpoint = { ...stream.endpoint, viewTicket: mint(stream.id, req.user.id) };
        res.set('Cache-Control', 'private, no-store');
    } catch { /* no ticket: the picture stays closed */ }
}

module.exports = { mint, userIdFor, attach, TICKET_MS };
