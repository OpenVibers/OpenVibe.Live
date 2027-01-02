/** The history listing keeps its public metadata contract, without booting an app or contacting Media. */
'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const routes = fs.readFileSync(path.join(__dirname, '../server/streaming/routes.js'), 'utf8');
const start = routes.indexOf("router.get('/:id/history',");
const end = routes.indexOf('\n});', start);
assert.ok(start >= 0 && end > start, 'history listing exists');
const route = routes.slice(start, end);
assert.ok(/const seen = vod && \(canSeeHidden \|\| lookups\.isPublic\(vod\)\) && await access\.canView\(req\.user, vod\)\.catch\(\(\) => false\);/.test(route),
    'history metadata requires the public listing decision as well as the existing view check');
assert.ok(/const canSeeHidden = !!\(req\.user && \(Number\(req\.user\.id\) === Number\(stream\.user_id\) \|\| can\(req\.user, 'staff\.content\.view_private'\)\)\);/.test(route),
    'history uses the existing owner/staff convention');
assert.match(route, /const src = seen && !recording \?/);
assert.match(route, /vod_id: seen \? p\.vod_id : null/);
console.log('stream-history-public-listing: public listing contract retained');
