'use strict';
// Deleting from storage is the owner's alone (plan §K.10, the owner 11-13: admins see every service's storage to
// moderate it; only the owner deletes). The admin Storage tab's bulk deletes of recordings and clips check for the owner.
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const admin = fs.readFileSync(path.join(__dirname, '..', 'server', 'admin', 'routes.js'), 'utf8');
assert.match(admin, /router\.delete\('\/storage\/vods\/bulk', permissions\.requireOwner, async/, 'recordings: the owner deletes');
assert.match(admin, /router\.delete\('\/storage\/clips\/bulk', permissions\.requireOwner, async/, 'clips: the owner deletes');
assert.ok(!/router\.delete\('\/storage\/[a-z]+\/bulk', async/.test(admin), 'no bulk storage delete without the owner check');

const permissions = require('../server/auth/permissions');
const run = (user) => {
    let status = 200, passed = false;
    const res = { status(s) { status = s; return this; }, json() { return this; } };
    permissions.requireOwner({ user }, res, () => { passed = true; });
    return { status, passed };
};
assert.strictEqual(run({ id: 1, role: 'admin', is_owner: 0 }).passed, false, 'an admin who is not the owner is turned away');
assert.strictEqual(run({ id: 1, role: 'admin', is_owner: 0 }).status, 403);
assert.strictEqual(run({ id: 3, role: 'admin', is_owner: 1 }).passed, true, 'the owner deletes');
console.log('storage deletes: the owner\'s alone; admins see the storage');
