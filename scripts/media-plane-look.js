#!/usr/bin/env node
'use strict';
/**
 * A look at the media plane (docs/media-plane.md) that does not take it over from the attached Live: what it holds,
 * in numbers, its release, its protocol and its `can`. Nothing in it is a stream key, a token or an address. For the
 * health check and for the plane's own update, which may move the plane only while it holds nobody.
 *
 *   node scripts/media-plane-look.js           prints the look; exit 0, or 2 when no plane answers
 *   node scripts/media-plane-look.js --idle    exit 0 only when the plane holds nobody, 1 when somebody is on it
 *   node scripts/media-plane-look.js --json    the look as JSON
 *
 * Reads LIVE_MEDIA_PLANE_SOCKET and LIVE_MEDIA_PLANE_SECRET from the environment (Live's env file), as the service user
 * that owns the socket.
 */
const { look, planeSocket } = require('../server/media-plane/client');

function lines(l) {
    const h = l.held || {};
    return [
        `media plane: release ${l.release || 'unknown'}, protocol ${l.protocol}, up since ${l.startedAt}`,
        `can: ${(l.can || []).join(', ') || 'nothing beyond WHIP and WHEP'}`,
        `Live attached: ${l.attached ? 'yes' : 'no'}`,
        `holds: ${l.rooms} room(s), ${h.transport} transport(s), ${h.producer} producer(s), ${h.consumer} consumer(s), ` +
            `${h.process} ffmpeg, ${h.relay} RobotStreamer relay(s) (${l.sending} sending)`,
        l.idle ? 'nobody is on the plane' : 'somebody is on the plane',
    ];
}

async function main(argv) {
    let l;
    try { l = await look(); } catch (err) {
        console.error(`no media plane at ${planeSocket()}: ${err.message}`);
        return 2;
    }
    console.log(argv.includes('--json') ? JSON.stringify(l) : lines(l).join('\n'));
    if (argv.includes('--idle')) return l.idle ? 0 : 1;
    return 0;
}

if (require.main === module) main(process.argv.slice(2)).then((code) => { process.exitCode = code; });

module.exports = { main, lines };
