'use strict';
// LIVE_SHARED_PLAYER (server/streaming/shared-player.js; plan-one-player step 4): the channel player's buttons are the
// shared player's only when the switch says so. Off by default; `owner` turns it on for the site's owner alone, `staff`
// for the owner, admins and global mods, `on` for everyone. The site setting live_shared_player wins over the environment, so it goes on and off again without a
// release. The channel answer carries it as shared_player, the channel page hands it to the player, and the player
// reads only that.
//   node test/shared-player-switch.test.js
const assert = require('assert');
const fs = require('fs');
const path = require('path');

(async () => {
    const db = require('../server/db/database');
    await db.initDb();
    const { sharedPlayerFor, mode } = require('../server/streaming/shared-player');
    const owner = { id: 1, role: 'admin', is_owner: 1 }, admin = { id: 2, role: 'admin' }, viewer = { id: 3, role: 'user' };
    const gmod = { id: 4, role: 'global_mod' }, streamer = { id: 5, role: 'streamer' }, flagged = { id: 6, role: 'user', is_owner: 1 };
    const who = async () => [await sharedPlayerFor(owner), await sharedPlayerFor(admin), await sharedPlayerFor(viewer), await sharedPlayerFor(null)];
    const staffWho = async () => [await sharedPlayerFor(gmod), await sharedPlayerFor(streamer), await sharedPlayerFor(flagged)];

    assert.deepStrictEqual(['', 'off', 'OFF', 'no', 'owner', ' Owner ', 'staff', 'STAFF', 'on', '1', 'true', null].map(mode), ['off', 'off', 'off', 'off', 'owner', 'owner', 'staff', 'staff', 'on', 'on', 'on', 'off'], 'the words the switch takes');

    delete process.env.LIVE_SHARED_PLAYER;
    assert.deepStrictEqual(await who(), [false, false, false, false], 'off by default, for everyone, the owner too');

    process.env.LIVE_SHARED_PLAYER = 'owner';
    assert.deepStrictEqual(await who(), [true, false, false, false], 'owner: the site owner alone (not another admin, a viewer or a visitor)');
    assert.deepStrictEqual(await staffWho(), [false, false, false], 'owner: not a global mod, a streamer or a user with a stray owner flag');
    process.env.LIVE_SHARED_PLAYER = 'staff';
    assert.deepStrictEqual(await who(), [true, true, false, false], 'staff: the owner and an admin, not a viewer or a visitor');
    assert.deepStrictEqual(await staffWho(), [true, false, false], 'staff: a global mod too, not a streamer or a user with a stray owner flag');
    process.env.LIVE_SHARED_PLAYER = 'on';
    assert.deepStrictEqual(await who(), [true, true, true, true], 'on: everyone');

    // The site setting wins over the environment: off again, and on for the owner, without a release.
    await db.setSetting('live_shared_player', 'off');
    assert.deepStrictEqual(await who(), [false, false, false, false], 'the setting turns it off over the environment');
    delete process.env.LIVE_SHARED_PLAYER;
    await db.setSetting('live_shared_player', 'owner');
    assert.deepStrictEqual(await who(), [true, false, false, false], 'the setting turns it on for the owner');
    await db.setSetting('live_shared_player', 'staff');
    assert.deepStrictEqual(await who(), [true, true, false, false], 'the setting turns it on for the staff');
    await db.setSetting('live_shared_player', '');
    assert.deepStrictEqual(await who(), [false, false, false, false], 'an empty setting leaves it to the environment: off');

    // The way to the player: the channel answer, the channel page, the player (nothing else turns it on).
    const read = (f) => fs.readFileSync(path.join(__dirname, '..', f), 'utf8');
    assert.match(read('server/streaming/routes.js'), /sharedPlayerFor\(req\.user\) \? \{ shared_player: true \} : \{\}/, 'the channel answer says shared_player for this viewer only when on');
    assert.match(read('public/js/app-channel.js'), /window\.OV_LIVE_SHARED_PLAYER = data\.shared_player === true;/, 'the channel page hands the answer to the player');
    const player = read('public/js/stream-player.js');
    assert.match(player, /if \(window\.OV_LIVE_SHARED_PLAYER !== true \|\| jsmpeg/, 'the player takes the shared row only when told, and never for a JSMpeg canvas');
    assert.strictEqual((player.match(/OV_LIVE_SHARED_PLAYER/g) || []).length, 1, 'the player reads the switch in one place');
    // Read on the server only: nothing on the page turns it on from the address (?shared=1 and the like).
    for (const f of ['public/js/app-channel.js', 'public/js/stream-player.js', 'public/js/stream-player-shared.js']) {
        assert.doesNotMatch(read(f), /(location\.search|URLSearchParams)[^\n]*shared/i, `${f} never reads the switch from the address`);
    }
    console.log('shared-player-switch: off by default, owner first, then the staff, on for everyone, the site setting over the environment, carried to the player ok');
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
