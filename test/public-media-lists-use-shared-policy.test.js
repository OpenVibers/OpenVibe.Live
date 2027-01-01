'use strict';
// Source regression for the public list adapters: use the shared listing policy before
// enriching rows. Keep this test independent of databases, requests and real media.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
for (const name of ['vods', 'clips']) {
    const src = fs.readFileSync(path.join(__dirname, '..', 'server/media-proxy', name + '.js'), 'utf8');
    const start = src.indexOf("router.get('/',");
    const publicList = src.slice(start, src.indexOf('\n});', start));
    assert.ok(start >= 0, name + ': public list is present');
    assert.ok(/const \{ isPublic \} = require\('\.\/lookups'\)/.test(src), name + ': use shared public listing policy');
    assert.ok(/\.filter\(isPublic\).*?\.map\(withUserFields\)/s.test(publicList), name + ': policy precedes list presentation');
}
console.log('public-media-lists-use-shared-policy: both adapters checked');
