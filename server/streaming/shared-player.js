'use strict';
/**
 * LIVE_SHARED_PLAYER (plan-one-player step 4, docs/player-controls.md): whether the channel player's buttons are the
 * shared player's (openvibe-shared player.js, laid over Live's own picture) for this viewer. Off by default.
 *
 *   off (or unset)   everyone keeps Live's own row
 *   owner            the site's owner gets the shared row; everyone else Live's own
 *   staff            the owner, admins and global mods (permissions.isStaff) get it; everyone else Live's own
 *   on               everyone gets the shared row
 *
 * The site setting `live_shared_player` (Admin, Settings: kept with who changed it and why, rolled back from there)
 * wins over the environment's LIVE_SHARED_PLAYER, so it turns on and off again without a release or a restart.
 * Who is who comes from the signed-in account on the server (req.user), never from the page or its address.
 * The channel answer carries the result as `shared_player: true` (server/streaming/routes.js).
 */
const db = require('../db/database');
const { isOwner, isStaff } = require('../auth/permissions');

function mode(value) {
    const v = String(value == null ? '' : value).trim().toLowerCase();
    if (v === 'on' || v === '1' || v === 'true') return 'on';
    return v === 'owner' || v === 'staff' ? v : 'off';
}

async function sharedPlayerFor(user) {
    let kept = null;
    try { kept = await db.getSetting('live_shared_player'); } catch { kept = null; }
    const m = mode(kept == null || kept === '' ? process.env.LIVE_SHARED_PLAYER : kept);
    return m === 'on' || (m === 'owner' && isOwner(user)) || (m === 'staff' && isStaff(user));
}

module.exports = { sharedPlayerFor, mode };
