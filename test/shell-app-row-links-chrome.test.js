'use strict';
// The shared app row outside the home: app.js's common-shell handler sends its same-site links (Build & Mod →
// /documentation) through handleLinkClick by mouse, Enter and touch, once, and leaves links outside a shared row alone.
// These are the four "row outside home" cells of home-app-row-links-chrome.test.js (390 and 1280 px, Paper and Vibe),
// run in their own process so each file stays inside the runner's 120 s a file (test/run.js).
//   node test/shell-app-row-links-chrome.test.js
process.env.OV_APP_ROW_CELLS = 'outside';
require('./home-app-row-links-chrome.test.js');
