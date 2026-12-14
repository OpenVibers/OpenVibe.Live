'use strict';
// The page that is not here is OpenVibe's one design (12-13, the owner, of a "not found" page on a phone: "the button styles
// are lame, need icons, and the overall layout and design for these kinda pages needs overhaul"): showNotFound draws the
// plain page at once and then openvibe-shared's kit.gone, loaded only on a missing page (features.json notFound: kit.js
// and kit.css), with Live's three ways on and their icons, a search of Live, the channel a bare /name meant and the
// channels live now, and a report link.
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..');
const features = JSON.parse(fs.readFileSync(path.join(root, 'public', 'features.json'), 'utf8')).features;
assert.deepStrictEqual(features.notFound, { css: ['/shared/kit.css'], js: ['/shared/kit.js'] }, 'the kit loads only for a missing page');

const app = fs.readFileSync(path.join(root, 'public', 'js', 'app.js'), 'utf8');
const show = app.slice(app.indexOf('function showNotFound('), app.indexOf('function upgradeNotFound('));
assert.ok(/upgradeNotFound\(el, \{ title, message, bare:/.test(show), 'showNotFound hands over to the shared page');
const up = app.slice(app.indexOf('function upgradeNotFound('));
assert.ok(/window\.ov\.load\('notFound'\)/.test(up), 'it loads the notFound feature');
assert.ok(/K\.gone\(\{/.test(up) && /status: 404/.test(up), 'and draws kit.gone with the status');
for (const [href, iconName] of [['/', 'live'], ['/content', 'video'], ['/chat', 'chat']]) {
    assert.ok(up.includes(`href: '${href}'`) && up.includes(`icon: '${iconName}'`), `a way on to ${href} with its ${iconName} icon`);
}
assert.ok(/search: \{ action: '\/search', name: 'q'/.test(up), 'a search of Live');
assert.ok(/api\('\/streams'\)/.test(up) && /meta: 'Live now'/.test(up), 'the channels live now to open instead');
assert.ok(/'s channel`/.test(up), 'the channel a bare /name meant');
assert.ok(/openvibe\.help\/tickets\/new/.test(up), 'a report link');
assert.ok(/location\.pathname !== path/.test(up), 'never drawn over a page the person has moved on to');
assert.ok(/handleLinkClick\(e, a\.getAttribute\('href'\)\)/.test(up), 'its links stay in the app');

// The kit really has what it is asked for (the pinned openvibe-shared).
const kit = require('openvibe-shared/kit');
for (const n of ['live', 'video', 'chat', 'link-off', 'user']) assert.ok(kit.ICONS.includes(n), `the kit has the ${n} icon`);
assert.ok(/ovk-gone/.test(kit.gone({ title: 'x' })), 'kit.gone draws');
console.log('not-found-kit: Live\'s missing page is kit.gone, its ways on with icons, search, live channels and a report link');
