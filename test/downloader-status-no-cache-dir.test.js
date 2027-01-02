'use strict';
// The status response describes availability only. Exercise its actual route
// declaration with inert dependencies, no downloader process, files or server.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const source = fs.readFileSync(path.join(__dirname, '../server/media/routes.js'), 'utf8');
const marker = "router.get('/downloader/status',";
const start = source.indexOf(marker);
const end = source.indexOf('\n});', start);
assert.ok(start >= 0 && end > start, 'the existing status route is present');

for (const available of [true, false]) {
    let response, reads = 0;
    const auth = () => { throw Error('not part of this response test'); };
    const router = { get(route, middleware, handler) {
        assert.equal(route, '/downloader/status');
        assert.equal(middleware, auth, 'the existing middleware remains attached');
        handler({}, { json(body) { response = JSON.parse(JSON.stringify(body)); } });
    } };
    const downloader = { isAvailable: () => available, get CACHE_DIR() { reads++; return 'not-a-real-cache-location'; } };
    vm.runInNewContext(source.slice(start, end + 4), { router, requireAuth: auth, downloader });
    assert.deepEqual(response, { available }, 'status reports availability, not a cache location');
    assert.equal(reads, 0, 'the response need not read the internal cache location');
}
console.log('downloader-status-no-cache-dir: both availability states expose only their public boolean');
