'use strict';
/**
 * Who sends a person's restreams (the one-system plan, step 4): Live's own FFmpeg ('live') or OpenRestream, from the
 * one feed of the stream (server/openre/live-feed.js, 'openre').
 *
 *   LIVE_RESTREAM_BY=live    the default: everybody restreams through Live, users.restream_by is not read. Setting
 *                            it back is the way back for everybody at once.
 *   LIVE_RESTREAM_BY=person  only people whose users.restream_by is 'openre' (the pilot: OpenRestream's
 *                            scripts/migrate-from-live.js moved their destinations first).
 *   LIVE_RESTREAM_BY=openre  everybody, except people kept on 'live' (their two sides differed, or their first
 *                            streams there did not reach the same destinations).
 * Anything else reads as 'live'. 'openre' also needs OpenRestream configured (OPENRE_URL, OV_OAUTH_CLIENT_SECRET).
 */
const db = require('../db/database');
const client = require('./openre-client');

function mode(raw = process.env.LIVE_RESTREAM_BY) {
    const v = String(raw || '').trim().toLowerCase();
    return v === 'person' || v === 'openre' ? v : 'live';
}

/** 'openre' when this person's restreams go through OpenRestream, else 'live'. */
async function restreamBy(userId) {
    const m = mode();
    if (m === 'live' || !client.enabled()) return 'live';
    const id = Number(userId);
    if (!Number.isSafeInteger(id) || id < 1) return 'live';
    const row = await db.get('SELECT restream_by FROM users WHERE id = ?', [id]);
    const own = row ? row.restream_by : null;
    if (m === 'person') return own === 'openre' ? 'openre' : 'live';
    return own === 'live' ? 'live' : 'openre';
}

module.exports = { mode, restreamBy };
