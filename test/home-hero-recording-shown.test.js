'use strict';
// The home presentation paths use the common recording helper. All inputs to
// these renderers are invented, already-approved display metadata; there is no
// application startup, provider, database, media, account or network request.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const read = (file) => fs.readFileSync(path.join(__dirname, '..', file), 'utf8');
const home = read('server/home/routes.js');
const seo = read('server/seo/pages.js');
const segment = (code, first, after) => {
    const start = code.indexOf(first), end = code.indexOf(after, start + first.length);
    assert.ok(start >= 0 && end > start, `present: ${first}`);
    return code.slice(start, end);
};
const now = 100_000;
const sample = [
    { vodId: 11, userId: 21, title: 'Paper stars', thumbnail: 'https://example.invalid/stars.jpg', offset: 3, freshUntil: now + 5000 },
    { vodId: 11, userId: 21, title: 'Another star', thumbnail: 'https://example.invalid/more.jpg', offset: 4, freshUntil: now + 6000 },
    { vodId: 12, userId: 22, title: 'Origami boat', thumbnail: 'https://example.invalid/boat.jpg', offset: 8, freshUntil: now + 7000 },
];
const owners = new Map([[11, 21], [12, 22]]);
const calls = [], projected = [];
const helper = read('server/media-proxy/recording-shown.js');
const ownerMetadata = async (id) => { projected.push(id); return owners.get(id); };
// Execute the actual new batching function, leaving the individual source
// proof opaque. The legacy tree doesn't have this batch entry at all.
const batch = helper.includes('async function momentOwners(')
    ? vm.runInNewContext(segment(helper, 'async function momentOwners(', 'async function streamShown(') + '\nmomentOwners;', { momentOwner: ownerMetadata })
    : async (ids) => new Map(await Promise.all(ids.map(async (id) => [id, await ownerMetadata(id)])));
const shared = { momentOwners: async (ids, opts) => {
    calls.push([...ids]);
    return batch(ids, opts);
} };
const routes = { exports: { heroMomentFrames: async () => sample } };
const ctx = {
    module: routes,
    require(name) {
        if (name === '../media-proxy/recording-shown') return shared;
        if (name === '../home/routes') return routes.exports;
        if (name === '../ai/moment-frames') return { isHeroFrameUrl: () => false };
        throw Error('unrelated module: ' + name);
    },
    // Main's old local dependency is a neutral metadata stand-in too; both
    // versions must render the same display data. Only the delegation differs.
    publicMomentOwner: async (id) => owners.get(id),
    currentHeroPastes: async (rows) => rows,
    db: { getPeopleByIds: async () => new Map([[21, {username:'sample21', display_name:'Paper'}], [22, {username:'sample22', display_name:'Boat'}]]) },
    videoUrl: (_kind, id, offset) => `/sample/${id}/${offset}`,
    Date: { now: () => now },
    AbortSignal,
};
vm.createContext(ctx);
vm.runInContext(segment(home, 'function momentCard(m)', '// Verify the selected local JPEG') + '\n' +
    segment(home, '// Media\'s newest answer about each recording', 'const { publicOk }') + '\n' +
    'module.exports.heroMoments = heroMoments; module.exports.heroFrames = heroFrames; module.exports.withMoments = _withLiveMoments;', ctx);
vm.runInContext(segment(seo, 'async function _homeHeroImage()', '/** The first hero layer') + '\nmodule.exports.firstImage = _homeHeroImage;', ctx);

(async () => {
    const display = await routes.exports.heroMoments();
    assert.deepEqual(Array.from(display, (m) => [m.title, m.display_name, m.expires_in]), [
        ['Paper stars', 'Paper', 5000], ['Another star', 'Paper', 6000], ['Origami boat', 'Boat', 7000],
    ]);
    const tiles = display.map((m) => ({ kind:'moment', href:m.href, title:'Old caption', thumbnail:m.thumbnail }));
    const collage = routes.exports.withMoments({ media: tiles }, display);
    assert.deepEqual(Array.from(collage.media, (m) => [m.title, m.href]), [
        ['Paper stars', '/sample/11/3'], ['Another star', '/sample/11/4'], ['Origami boat', '/sample/12/8'],
    ]);
    assert.equal(await routes.exports.firstImage(), sample[0].thumbnail);
    // Each independent public presentation read uses the shared batch once;
    // the duplicate recording still produces two distinct cards in order.
    assert.deepEqual(calls, [[11, 12], [11, 12]], 'shared recording helper for both presentation reads');
    assert.deepEqual(projected, [11, 12, 11, 12], 'one metadata read per distinct recording per presentation');
    assert.match(helper, /module\.exports\s*=\s*\{[^}]*\bmomentOwners\b/);
    console.log('home hero: shared recording metadata, ordered cards, collage and first frame');
})().catch((err) => { console.error(err); process.exitCode = 1; });
