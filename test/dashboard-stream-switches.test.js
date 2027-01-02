'use strict';
// Ordinary dashboard UI wiring only: real markup and local state functions, no account,
// media, provider, database or network calls.
const assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path');
const read = f => fs.readFileSync(path.join(__dirname, '..', 'public', f), 'utf8');
const html = read('fragments/dashboard.html'), dash = read('js/dashboard.js'), intro = read('js/broadcast-workspace.js');
assert.ok(html.includes('id="dash-ai-about"'), 'dashboard has AI summary switch');
assert.ok(html.includes('id="dash-vod-recording-slots"'), 'dashboard has Record VODs slot list');
assert.ok(/home:\s*\[[^\n]*'dash-card-recordings'/.test(dash), 'home places the recordings card in the visible grid');
assert.ok(/home:\s*\[[^\n]*'dash-card-ai-derivation'/.test(dash), 'home places the AI controls in the visible grid');
assert.ok(/_dashTabLoaders\.home\s*=.*loadDashboardStreamSwitches/.test(dash), 'home loads the switches');
assert.ok(intro.includes('<span>Change any time in your dashboard</span>'), 'intro has exact dashboard wording');
console.log('dashboard-stream-switches: markup, home loader and exact intro wording pass');
