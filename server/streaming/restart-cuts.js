'use strict';
/**
 * `restart_cuts` in /api/ready and /api/streams (docs/media-plane.md): how many live streams a restart of Live now
 * would cut. A stream whose source sends into an attached media plane on a transport the next Live takes back (a WHIP
 * ingest, a browser studio on a plane that says `broadcast`) goes on, and so does OBS through OpenRestream's RTMP door
 * (LIVE_RTMP_DOOR, rtmp-door.js); every other live stream (RTMP, JSMPEG, Live's
 * own worker, the switch off) is cut. A deploy can restart Live at once while this is 0. One number, never which.
 */
const db = require('../db/database');
const sfu = require('./webrtc-sfu');

async function restartCuts() {
    const rows = await db.all('SELECT id FROM streams WHERE is_live = 1');
    const rtmp = require('./rtmp-server');   // OBS through OpenRestream's door (rtmp-door.js) goes on too
    return rows.filter((r) => !sfu.carriedThroughRestart(Number(r.id)) && !rtmp.carriedThroughRestart(Number(r.id))).length;
}

module.exports = { restartCuts };
