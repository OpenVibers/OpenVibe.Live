const assert = require('assert');
const broadcastServer = require('../server/streaming/broadcast-server');
const config = require('../server/config');

const originalTurn = {
    url: config.turn.url,
    username: config.turn.username,
    credential: config.turn.credential,
};

try {
    config.turn.url = 'http://invalid.example.com:3478';
    config.turn.username = 'user';
    config.turn.credential = 'pass';
    const iceServers = broadcastServer._getIceServers();
    assert.deepStrictEqual(iceServers, [], 'An invalid TURN URL is skipped, and there is no public STUN (12-18: no one learns an address)');

    config.turn.url = 'turn:turn.example.com:3478';
    config.turn.username = 'user';
    config.turn.credential = 'pass';
    const iceServers2 = broadcastServer._getIceServers();
    assert.strictEqual(iceServers2.length, 2, 'A valid TURN URL produces its UDP and TCP entries, and nothing else');
    assert.strictEqual(iceServers2[0].urls, 'turn:turn.example.com:3478');
    assert.strictEqual(iceServers2[0].username, 'user');
    assert.strictEqual(iceServers2[0].credential, 'pass');
    assert.strictEqual(iceServers2[1].urls, 'turn:turn.example.com:3478?transport=tcp');

    const normalized = config._normalizeTurnUrl('turn://turn.example.com:3478');
    assert.strictEqual(normalized, 'turn:turn.example.com:3478');

    const normalizedSecure = config._normalizeTurnUrl('turns://turn.example.com:5349');
    assert.strictEqual(normalizedSecure, 'turns:turn.example.com:5349');

    console.log('✅ ICE server sanitization regression tests passed');
} finally {
    config.turn.url = originalTurn.url;
    config.turn.username = originalTurn.username;
    config.turn.credential = originalTurn.credential;
}
