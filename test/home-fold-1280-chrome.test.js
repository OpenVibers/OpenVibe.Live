'use strict';
// The home's fold (test/home-fold-chrome.test.js says what is checked) at 1280 px, in a file of its own so that each width
// has the runner's time to itself (the walk is test/helpers/home-fold-walk.js).
//   node test/home-fold-1280-chrome.test.js
const { skipped, walkHome } = require('./helpers/home-fold-walk');

(async () => {
    if (skipped()) { console.log('home-fold-1280-chrome: skipped (no Chrome)'); return; }
    await walkHome([1280, 800, false]);
    console.log('home-fold-1280-chrome: below the first screen folded at the first paint, opened near, by anchor, Tab and print, places kept (1280 px)');
})().then(() => process.exit(0)).catch((error) => { console.error(error); process.exit(1); });
