'use strict';
// Only the owner ends someone's broadcast (plan §K.12, the owner 11-13). Admins and global mods could force-end any stream
// but the owner's, through the admin Streams tab (DELETE /api/admin/streams/:id) and the stream route
// (DELETE /api/streams/:id). Now: the owner, or the streamer themself; staff keep editing and moderating streams.
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const read = (p) => fs.readFileSync(path.join(__dirname, '..', p), 'utf8');
const admin = read('server/admin/routes.js');
const streams = read('server/streaming/routes.js');

const force = admin.slice(admin.indexOf("router.delete('/streams/:id'"), admin.indexOf('await db.endStream(req.params.id'));
assert.match(force, /if \(!permissions\.isOwner\(req\.user\) && req\.user\.id !== stream\.user_id\) \{\s*return res\.status\(403\)\.json\(\{ error: "Only the owner can end someone's broadcast" \}\);/, 'the Streams tab: the owner or the streamer');

const end = streams.slice(streams.indexOf("router.delete('/:id', requireAuth"), streams.indexOf("await db.endStream(stream.id, stream.user_id === req.user.id ? 'streamer' : 'staff');"));
assert.match(end, /if \(stream\.user_id !== req\.user\.id && !isSiteOwner\(req\.user\)\) \{/, 'the stream route: the owner or the streamer');
assert.ok(!/staffMayModerate\(req\.user, stream\.user_id\)\)\s*\{\s*return res\.status\(403\)\.json\(\{ error: 'Not your stream' \}\);/.test(end), 'staff no longer pass the end check');
assert.match(streams, /const \{ can, isOwner: isSiteOwner \} = require\('\.\.\/auth\/permissions'\);/);

// isOwner is the owner flag plus the admin rank: an admin without the flag is not the owner.
const { isOwner } = require('../server/auth/permissions');
assert.strictEqual(isOwner({ is_owner: 1, role: 'admin' }), true);
assert.strictEqual(isOwner({ is_owner: 0, role: 'admin' }), false);
assert.strictEqual(isOwner({ is_owner: 0, role: 'global_mod' }), false);
console.log('ending a broadcast: the owner, or the streamer');
