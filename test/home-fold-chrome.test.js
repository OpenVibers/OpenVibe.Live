'use strict';
// The home below its first screen is drawn when it comes near (12-29). At 390 px with the processor slowed 4x, style work
// in the first 8 s was 2.9 s; elements that are display:none are never styled, and content-visibility does not save it.
// index.html's head folds the blocks marked data-fold (their insides display:none, their place kept), public/js/home-fold.js
// opens them. Here the real home, served by Live, in Chrome at 390 px (touch); 768 and 1280 px are
// home-fold-768-chrome.test.js and home-fold-1280-chrome.test.js (the walk is test/helpers/home-fold-walk.js):
//   - at the first frame the fold is on, the hero is whole, every block on the first screen is open and a block further
//     down is folded;
//   - with no one touching it, a block two screens down stays folded, and nothing inside it was filled or tagged by the
//     home's scripts (the changelog keeps its spinner, the reveal tagged nothing); scrolled near, it opens;
//   - on the next visit each folded block keeps the place it takes open: opening them moves nothing (within 3 px);
//   - an #anchor in the page, Tab, and 10 s still after load (in order) open them all; a visit opened on an #anchor is
//     not folded; without scripts, printed, or when home-fold.js never comes, everything shows.
//   node test/home-fold-chrome.test.js
const assert = require('node:assert/strict');
const { quiet, settled, skipped, walkHome } = require('./helpers/home-fold-walk');

// retry-all-open-is-not-quiet (without Chrome too): a retry on which every block was already open (late=[]) measured
// nothing and does not pass; a retry that measured each folded block within the bound does.
const checked = (async () => {
    const two = [['openvibe', 288], ['updates', -374]], names = ['openvibe', 'updates'];
    assert.equal(quiet([], []).still, false, 'nothing folded, nothing measured: not still');
    assert.equal(quiet(names, []).still, false, 'folded but not measured: not still');
    assert.equal(quiet(names, [['openvibe', 2]]).still, false, 'one of two measured: not still');
    // quiet-counts-distinct-names: repeated measurements cannot stand in for a missing block.
    assert.equal(quiet(names, [['openvibe', 2], ['openvibe', 2]]).still, false, 'two measurements of one of two folded blocks: not still');
    assert.equal(quiet(names, [['openvibe', 2], ['openvibe', -3], ['updates', 3]]).still, true, 'both distinct names measured, including a repeated in-bound measurement');
    assert.equal(quiet(names, [['openvibe', 2], ['openvibe', 4], ['updates', 0]]).still, false, 'a repeated measurement outside the bound still fails');
    assert.equal(quiet(['openvibe', 'openvibe'], [['openvibe', 2], ['openvibe', 2]]).still, false, 'duplicate folded names are ambiguous, not still');
    assert.equal(quiet(names, [['openvibe', 2], ['updates', 0], ['hero', 50]]).still, true, 'each folded block within 3 px; one open at load is not counted');
    const runs = async (first, ...after) => { let n = 0; return (await settled(async () => first, async () => after[n++])).still; };
    assert.equal(await runs(quiet(names, two), quiet([], []), quiet([], [])), false, 'retries with everything open already do not pass');
    assert.equal(await runs(quiet(names, two), quiet(names, [['openvibe', 2], ['updates', 0]])), true, 'a retry measured 2/0 passes');
    assert.equal(await runs(quiet(names, two), quiet([], []), quiet(names, [['openvibe', 2], ['updates', 0]])), true, 'an all-open retry is tried past');
    assert.equal(await runs(quiet(names, two), quiet(names, two), quiet(names, two)), false, 'every visit +288/-374 fails');
})();

(async () => {
    await checked;
    if (skipped()) { console.log('home-fold-chrome: retry check passed; the browser part skipped (no Chrome)'); return; }
    await walkHome([390, 844, true], { withoutScripts: true });
    console.log('home-fold-chrome: below the first screen folded at the first paint, opened near, by anchor, Tab, idle and print, places kept (390 px); shown without scripts');
})().then(() => process.exit(0)).catch((error) => { console.error(error); process.exit(1); });
