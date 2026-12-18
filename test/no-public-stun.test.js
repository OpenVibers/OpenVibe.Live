'use strict';
/**
 * No one learns another person's address (12-18, the owner: "Don't use peer to peer systems anywhere… it shouldn't show
 * any IPs"): Live names no public STUN server anywhere (Google's learned the address of every caller, viewer and
 * streamer who asked), its ICE lists are TURN only, and the voice-call client (a peer mesh) relays through TURN only and
 * makes no connection without it.
 *   node test/no-public-stun.test.js
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const ROOT = path.join(__dirname, '..');
const files = [];
const walk = (dir) => fs.readdirSync(dir, { withFileTypes: true }).forEach((d) => {
    const p = path.join(dir, d.name);
    if (d.isDirectory()) { if (!/node_modules|vendor/.test(d.name)) walk(p); }
    else if (/\.(js|html)$/.test(d.name) && !/\.min\.js$/.test(d.name)) files.push(p);
});
walk(path.join(ROOT, 'server'));
walk(path.join(ROOT, 'public'));
const named = files.filter((f) => /stun:stun[0-9]?\.l\.google\.com|stun\.l\.google\.com/.test(fs.readFileSync(f, 'utf8')));
assert.deepStrictEqual(named.map((f) => path.relative(ROOT, f)), [], 'no file names a public STUN server');

const call = fs.readFileSync(path.join(ROOT, 'public', 'js', 'call.js'), 'utf8');
const made = call.match(/new RTCPeerConnection\(([^)]*)\)/g) || [];
assert.ok(made.length >= 1, 'the call client makes its connections here');
made.forEach((m) => assert.ok(/iceTransportPolicy: 'relay'/.test(m), `${m} relays only`));
assert.ok(/if \(!_iceServers\.length\) \{ console\.warn\('\[Call\] No relay/.test(call), 'no connection without the relay');
assert.ok(/if \(!_iceServers\.length\) \{   \/\/ 12-18: no relay, no call/.test(call), 'a call does not start without the relay');
assert.ok(/every\(\(u\) => \/\^turns\?:\/i\.test\(String\(u\)\)\) && s\.username && s\.credential/.test(call), 'only credentialed turn:/turns: entries are kept');

const routes = fs.readFileSync(path.join(ROOT, 'server', 'auth', 'routes.js'), 'utf8');
assert.ok(/router\.get\('\/ice-servers'[\s\S]{0,120}const servers = \[\];/.test(routes), 'GET /api/auth/ice-servers starts from nothing, TURN only');
console.log('no-public-stun: no public STUN anywhere, ICE lists are TURN only, calls relay only');
