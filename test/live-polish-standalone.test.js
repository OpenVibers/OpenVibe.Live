'use strict';
// M2-1220-B L1 (standalone public pages): the polish-audit fixes as assertions —
//  - /banned: no sideways overflow (fixed layers clip their oversized pseudos, stable scrollbar
//    gutter), the slam-in stamp's entry scale fits a 390px phone (scale(4) expanded the layout
//    viewport to 669px), and message labels are at least 12px;
//  - legal pages (dmca/tos/privacy): topbar brand and footer links are 44px targets;
//  - channel embed: the LIVE badge is at least 12px and the 18+ gate button is 44px tall.
// Reverting any of those changes fails this suite (verified against origin/main copies).

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const root = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');
const cssRule = (css, sel) => { const m = css.match(new RegExp(sel.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '\\s*\\{([^}]*)\\}')); return m ? m[1] : ''; };

{
    const banned = read('public/banned.html');
    assert.match(cssRule(banned, '.bg'), /overflow:\s*hidden/, 'banned: grain layer clips its oversized pseudo');
    assert.match(cssRule(banned, '.vignette'), /overflow:\s*hidden/, 'banned: vignette clips too');
    assert.match(banned, /scrollbar-gutter:\s*stable/, 'banned: stable scrollbar gutter (no 7px fixed-layer overhang)');
    assert.match(banned, /overflow-x:\s*clip/, 'banned: html/body clip sideways overflow');
    const slam = banned.match(/@keyframes slam \{ 0% \{[^}]*scale\(([\d.]+)\)/);
    assert.ok(slam && Number(slam[1]) <= 2, `banned: slam entry scale fits a phone (was 4, got ${slam && slam[1]})`);
    const label = cssRule(banned, '.msg small');
    const labelSize = parseFloat((label.match(/font-size:\s*([\d.]+)rem/) || [])[1] || '0') * 16;
    assert.ok(labelSize >= 12, `banned: message labels >= 12px (got ${labelSize}px)`);
    const reason = cssRule(banned, '.reason small');
    const reasonSize = parseFloat((reason.match(/font-size:\s*([\d.]+)rem/) || [])[1] || '0') * 16;
    assert.ok(reasonSize >= 12, `banned: reason labels >= 12px (got ${reasonSize}px)`);
}

for (const rel of ['public/dmca.html', 'public/tos.html', 'public/privacy.html']) {
    const page = read(rel);
    assert.match(cssRule(page, '.topbar-brand'), /min-height:\s*44px/, `${rel}: topbar brand is a 44px target`);
    assert.match(cssRule(page, '.page-footer a'), /min-height:\s*44px/, `${rel}: footer links are 44px targets`);
}

{
    const embed = read('server/streaming/channel-embed.js');
    assert.match(embed, /\.badge\{[^}]*font-size:12px/, 'embed: LIVE badge text is 12px');
    assert.match(embed, /#gate button\{[^}]*min-height:44px/, 'embed: 18+ gate button is a 44px target');
}

console.log('live-polish-standalone: banned overflow/labels, legal targets, embed badge/gate pass');
