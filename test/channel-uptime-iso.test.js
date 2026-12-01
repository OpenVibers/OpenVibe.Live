'use strict';
// The channel player's uptime reads an ISO start time as it is and a SQL one as UTC (12-01: the owner's robot stream
// came with "2026-12-01T00:45:59Z", startUptime appended another Z and the player said NaN:NaN:NaN).
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const src = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'app-channel.js'), 'utf8');
const m = /function startUptime\(startedAt\) \{[\s\S]*?\n\}/.exec(src);
assert.ok(m, 'startUptime exists');
const el = { textContent: '' };
const now = Date.parse('2026-12-01T01:00:00Z');
const ctx = vm.createContext({
    document: { getElementById: () => el }, setInterval: () => 0, clearInterval: () => {}, uptimeInterval: null,
    Date: class extends Date { static now() { return now; } }, Number, String, Math,
});
vm.runInContext(m[0], ctx);
ctx.startUptime('2026-12-01T00:45:59Z');
assert.strictEqual(el.textContent, '0:14:01', 'an ISO time');
ctx.startUptime('2026-12-01 00:30:00');
assert.strictEqual(el.textContent, '0:30:00', 'a SQL time is UTC');
el.textContent = 'kept';
ctx.startUptime('not a time');
assert.strictEqual(el.textContent, 'kept', 'a bad time draws nothing rather than NaN');
console.log('channel uptime: ISO and SQL start times, never NaN');
