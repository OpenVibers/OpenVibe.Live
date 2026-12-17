'use strict';
/**
 * OpenVibe.Live — tell search engines when a channel page goes live (M16, IndexNow on publish).
 *
 * server/index.js creates the IndexNow client once at boot (openvibe-shared/indexnow) and hands it
 * here with use(). db.createStream calls pingStreamStarted() after its transaction commits — every
 * fresh broadcast funnels through createStream (the Go Live page, direct RTMP, OpenRestream mirrors),
 * so this one call covers them all; a resumed broadcast creates nothing and pings nothing, and the
 * client's 10-minute cooldown absorbs encoder flapping. Banned and test accounts never ping. The
 * shared client is silent under LIVE_DRILL and in tests. Nothing here runs at module load, and a
 * ping never throws into its caller.
 */
const config = require('./config');
const db = require('./db/database');

let client = null;

/** Install the client booted in server/index.js. A missing/disabled client means pinging is off. */
function use(indexnow) {
    client = indexnow && indexnow.enabled ? indexnow : null;
}

/** Queue a ping for the streamer's channel page. Fire-and-forget; never throws. */
async function pingStreamStarted(userId) {
    try {
        if (!client) return false;
        const user = await db.getUserById(userId);
        if (!user || user.is_banned || user.is_test) return false;
        const base = String(config.baseUrl || 'https://openvibe.live').replace(/\/$/, '');
        return client.pingSoon([`${base}/@${encodeURIComponent(user.username)}`]) > 0;   // the channel page's own shape (channelPath, client-side)
    } catch (err) {
        console.warn('[IndexNow] notify failed:', err.message);
        return false;
    }
}

module.exports = { use, pingStreamStarted };
