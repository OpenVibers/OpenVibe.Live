'use strict';
// The streamer dashboard's tabs are all in sight on a phone (Codex's UI note #99, 12-08): the shared .ch-tabs rule makes
// one row that scrolls sideways under a hidden scrollbar, so Chat, Robot & API, Monetize and Points were out of reach.
// The dashboard's own rule must win (more specific than .ch-tabs) and wrap.
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const css = fs.readFileSync(path.join(__dirname, '..', 'public', 'css', 'style.css'), 'utf8');
const rule = /\.ch-tabs\.dash-tabs\s*\{([^}]*)\}/.exec(css);
assert.ok(rule, 'a .ch-tabs.dash-tabs rule (two classes: it outranks .ch-tabs wherever it sits)');
assert.match(rule[1], /flex-wrap:\s*wrap/, 'the tabs wrap');
assert.match(rule[1], /overflow-x:\s*visible/, 'nothing scrolls out of sight');
assert.ok(!/(^|\n)\.dash-tabs\s*\{[^}]*flex-wrap/.test(css), 'no single-class rule the later .ch-tabs would override');
const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'fragments', 'dashboard.html'), 'utf8');
assert.match(html, /class="ch-tabs dash-tabs" id="dash-tabs"/, 'the dashboard\'s tab row carries both classes');
for (const t of ['home', 'content', 'moderation', 'chatai', 'controls', 'money', 'points']) assert.ok(html.includes(`data-dtab="${t}"`), t);
// The Content sub-tabs too (12-12, Codex's phone walk, UI note 581: AI Moments sat past the screen's edge).
const sub = /\.ch-tabs\.dash-subtabs\s*\{([^}]*)\}/.exec(css);
assert.ok(sub && /flex-wrap:\s*wrap/.test(sub[1]) && /overflow-x:\s*visible/.test(sub[1]), 'the Content sub-tabs wrap, outranking .ch-tabs');
assert.ok(!/(^|\n)\.dash-subtabs\s*\{[^}]*flex-wrap/.test(css), 'no single-class sub-tab rule the later .ch-tabs would override');
assert.match(html, /class="ch-tabs dash-subtabs" id="dash-content-subtabs"/);
// A phone: rows fill their width, so no tab is stranded alone (12-12, UI note 563); the bulk row's action stays readable (564).
assert.match(css, /@media \(max-width: 640px\) \{ \.ch-tabs\.dash-tabs > \.ch-tab, \.ch-tabs\.dash-subtabs > \.ch-tab \{ flex: 1 1 auto; justify-content: center; \} \}/);
assert.match(css, /\.dash-bulk-row > select \{ flex: none; min-width: 9\.5rem; \}/);
assert.match(html, /<label class="dash-bulk-row"[^>]*>\s*<select id="dash-bulk-action"/);
console.log('dashboard tabs: every tab in sight, the dashboard rule outranks the scrolling row');
