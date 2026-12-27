'use strict';
const assert = require('node:assert/strict');
const { createAvailability, watchStatus } = require('../public/js/bot-embed');

function clock() {
    let now = 1000, next = 0; const timers = new Map();
    return { now: () => now, setTimeout(fn, ms) { const id = ++next; timers.set(id, { fn, at: now + ms }); return id; },
        clearTimeout(id) { timers.delete(id); }, advance(ms) { now += ms; for (const [id, t] of [...timers]) if (t.at <= now) { timers.delete(id); t.fn(); } }, timers };
}
const t = clock(), changes = [];
const a = createAvailability({ ...t, onChange: (before, after) => changes.push([before, after]) });
assert.equal(a.state().online, null);
assert.equal(a.state().collapsed, false);
a.update(false); assert.equal(a.state().collapsed, true, 'positively offline at entry folds');
a.update(true); assert.equal(a.state().collapsed, false, 'online automatically opens');
a.update(false); assert.equal(a.state().collapsed, false, 'offline from online keeps the panel');
t.advance(599999); a.update(false); assert.equal(a.state().collapsed, false);
t.advance(1); assert.equal(a.state().collapsed, true, 'exact ten minutes, not extended by repeats');
assert.equal(a.state().lastOnlineAt, 1000);
a.toggle(); assert.equal(a.state().collapsed, false); assert.equal(a.state().forcePanel, true);
a.update(true); a.update(false); t.advance(600000); assert.equal(a.state().collapsed, false, 'manual open wins');
a.toggle(); a.update(true); assert.equal(a.state().collapsed, true, 'manual close wins while online');
a.stop(); t.advance(600000); assert.equal(t.timers.size, 0);
const b = createAvailability({ ...t }); b.update(true); b.unavailable(); t.advance(600000); assert.equal(b.state().collapsed, false, 'unknown is not offline');
b.update(false); t.advance(599999); assert.equal(b.state().collapsed, false); b.stop();

// Fake public status-only observer; no actual socket opens or device action is sent.
const fake = { sockets: [], WebSocket: class { constructor(url) { this.url = url; this.sent = []; fake.sockets.push(this); } send(value) { this.sent.push(JSON.parse(value)); } close() { if (this.onclose) this.onclose({ code: 1000 }); } }, setTimeout: t.setTimeout, clearTimeout: t.clearTimeout };
const statuses = [];
const stop = watchStatus({ robot_id: 'rob_fake123', url: 'https://openvibe.bot/panel/rob_fake123/embed' }, { win: fake, onStatus: value => statuses.push(value), onUnavailable: () => statuses.push(null) });
const sock = fake.sockets[0]; sock.onopen();
assert.equal(sock.sent.length, 1, 'read-only subscription only');
sock.onmessage({ data: JSON.stringify({ type: 'joined', state: { robot_id: 'rob_fake123', online: false } }) });
sock.onmessage({ data: JSON.stringify({ type: 'robot_state', state: { robot_id: 'rob_different', online: true } }) });
sock.onmessage({ data: JSON.stringify({ type: 'robot_state', state: { robot_id: 'rob_fake123', online: 'true' } }) });
sock.onmessage({ data: JSON.stringify({ type: 'robot_state', state: { robot_id: 'rob_fake123', online: true } }) });
assert.deepEqual(statuses, [false, true]); stop(); assert.equal(t.timers.size, 0);
console.log('bot-offline-ui: status, exact ten-minute grace, manual choice, unknown and observation all passed');
