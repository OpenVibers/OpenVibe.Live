'use strict';
/**
 * TURN over TLS: the ICE list can carry a turns: entry next to the plain TURN one, so a client on
 * a network that blocks the plain TURN port can still relay.
 *   node test/turn-tls.test.js
 */
const assert = require('assert');
process.env.NODE_ENV = 'test';
delete process.env.TURN_AUTH_SECRET;
delete process.env.TURN_TLS_URL;
const config = require('../server/config');
const turn = require('../server/net/turn');
const cases = require('./helpers/turn-url-cases');

config.turn = config.turn || {};
config.turn.url = 'turn:turn.example.org:3478';
config.turn.username = 'static-user';
config.turn.credential = 'static-pass';

// Without TURN_TLS_URL the list is what it was: the TURN url and its tcp variant.
let e = turn.turnEntries(config.turn.url, 'u7');
assert.strictEqual(e.length, 2, 'no TURN_TLS_URL means no turns: entry');
assert.strictEqual(e[0].urls, 'turn:turn.example.org:3478');
assert.strictEqual(e[1].urls, 'turn:turn.example.org:3478?transport=tcp');

// With TURN_TLS_URL the TLS relay joins the list, with the same credential.
process.env.TURN_TLS_URL = 'turns:turn.example.org:5349';
e = turn.turnEntries(config.turn.url, 'u7');
assert.strictEqual(e.length, 3, 'the turns: entry is added');
assert.strictEqual(e[2].urls, 'turns:turn.example.org:5349');
assert.strictEqual(e[2].username, 'static-user');
assert.strictEqual(e[2].credential, 'static-pass');

// The // form is normalized, and any port may be named (443 where a TLS listener answers it).
process.env.TURN_TLS_URL = 'turns://turn.example.org:443';
e = turn.turnEntries(config.turn.url, 'u7');
assert.strictEqual(e[2].urls, 'turns:turn.example.org:443', 'the // form is normalized');

// Firefox refuses ?transport=TCP (and with it the whole list, so a broadcaster's send transport, which has
// no retry, fails); Chromium takes it. The server sends the lower-case form every browser takes.
assert.strictEqual(turn.normalizeTurnsUrl('turns:turn.example.org:443?transport=TCP'), 'turns:turn.example.org:443?transport=tcp',
    'an upper-case transport goes out in lower case');
assert.strictEqual(turn.turnEntries(config.turn.url, 'u7', 'TURNS:turn.example.org:443?transport=Udp')[2].urls, 'turns:turn.example.org:443?transport=udp',
    'the TLS entry in the list carries the lower-case transport');

// The same holds for the configured TURN_URL itself, plain or TLS, whose entries lead the list (HTTP /api/auth/ice-servers
// and the broadcast socket both build it here): Firefox refuses turn:...?transport=UDP or TCP as it refuses turns:...TCP.
process.env.TURN_TLS_URL = 'turns:turn.example.org:443';
assert.deepStrictEqual(turn.turnEntries('turn:turn.example.org:3478?transport=TCP', 'u7').map((x) => x.urls),
    ['turn:turn.example.org:3478?transport=tcp', 'turns:turn.example.org:443'], 'an upper-case TCP TURN_URL goes out in lower case');
assert.deepStrictEqual(turn.turnEntries('turn:turn.example.org:3478?transport=UDP', 'u7').map((x) => x.urls),
    ['turn:turn.example.org:3478?transport=udp', 'turn:turn.example.org:3478?transport=tcp', 'turns:turn.example.org:443'],
    'an upper-case UDP TURN_URL goes out in lower case');
assert.deepStrictEqual(turn.turnEntries('turns:turn.example.org:443?transport=TCP', 'u7').map((x) => x.urls),
    ['turns:turn.example.org:443?transport=tcp'], 'a TLS TURN_URL with an upper-case transport goes out in lower case');
assert.deepStrictEqual(turn.turnEntries('turn:Turn.Example.org:3478', 'u7').map((x) => x.urls)[0], 'turn:Turn.Example.org:3478',
    'nothing but the transport value is rewritten');

// A turn: URL is not a TLS URL: refused, so the list never carries the plain TURN twice.
process.env.TURN_TLS_URL = 'turn:turn.example.org:3478';
assert.strictEqual(turn.turnEntries(config.turn.url, 'u7').length, 2, 'TURN_TLS_URL must be a turns: URL');

// A primary already naming TCP keeps main's single primary entry, with the optional sibling.
const tcp = config.turn.url + '?transport=tcp';
const tls = 'turns:turn.example.org:443?transport=tcp';
const urlsFor = (primary, sibling) => turn.turnEntries(primary, 'u7', sibling).map((entry) => entry.urls);
assert.deepStrictEqual(urlsFor(tcp, tls), [tcp, tls]);
assert.deepStrictEqual(urlsFor(tcp, ''), [tcp]);
const udp = config.turn.url + '?transport=udp';
assert.deepStrictEqual(urlsFor(udp, tls), [udp, tcp, tls]);
assert.deepStrictEqual(urlsFor(tls, tls), [tls]);
assert.deepStrictEqual(urlsFor(tls, 'turns:other.example.org:5349?transport=tcp'), [tls]);
assert.deepStrictEqual(urlsFor('', tls), []);

// A browser refuses one unusable entry by refusing the whole ICE list, so a value it would refuse
// must never reach the clients: the plain TURN relay keeps working without the TLS sibling.
for (const item of cases) {
    const normalized = turn.normalizeTurnsUrl(item.value);
    if (item.server === 'yes') {
        assert.ok(normalized, 'a usable TURN_TLS_URL is kept: ' + item.value);
        assert.strictEqual(turn.turnEntries(config.turn.url, 'u7', item.value).length, 3, 'the turns: entry joins the list: ' + item.value);
    } else {
        assert.strictEqual(normalized, '', 'an unusable TURN_TLS_URL is not a turns: URL: ' + item.value);
        assert.strictEqual(turn.turnEntries(config.turn.url, 'u7', item.value).length, 2, 'an unusable TURN_TLS_URL never joins the list: ' + item.value);
    }
}

// A bare TLS primary keeps main's existing list, without appending a TLS sibling.
delete process.env.TURN_TLS_URL;
e = turn.turnEntries('turns:turn.example.org:443', 'u7', 'turns:turn.example.org:443');
assert.strictEqual(e.length, 2, 'no duplicate for a turns: TURN url');

// With a short-lived secret the TLS entry carries the same expiring credential.
process.env.TURN_AUTH_SECRET = 'top-secret';
e = turn.turnEntries(config.turn.url, 'u7', 'turns:turn.example.org:5349');
assert.strictEqual(e[2].username, e[0].username, 'one credential for every entry');
assert.ok(e[2].credential.length > 0);

// Without any credential there is no entry at all: a browser refuses an unauthenticated turns: url.
delete process.env.TURN_AUTH_SECRET;
config.turn.username = '';
config.turn.credential = '';
assert.deepStrictEqual(turn.turnEntries(config.turn.url, 'u7', 'turns:turn.example.org:5349'), [], 'no credentials means no turns: entry');

console.log('turn over tls: all checks passed');
