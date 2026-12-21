'use strict';
/**
 * The TURN_TLS_URL shapes, with what the server does with them: 'yes' the server keeps the URL, 'no'
 * it drops it because a browser would refuse it, 'policy' it drops it because it is not a turns: URL
 * at all. What a browser makes of each shape is measured by the test that uses this table, in the
 * browser it runs in, and the rule that test checks is the one that matters: a URL a browser refuses
 * never reaches the clients.
 */
module.exports = [
    // The shapes a browser takes: the server keeps them.
    { value: 'turns:turn.example.org:5349', server: 'yes' },
    { value: 'turns:turn.example.org:443?transport=tcp', server: 'yes' },
    { value: 'turns:turn.example.org:443?transport=udp', server: 'yes' },
    { value: 'turns:turn.example.org:443?transport=TCP', server: 'yes' },
    { value: 'turns:turn.example.org', server: 'yes' },
    { value: 'turns:turn.example.org:65535', server: 'yes' },
    { value: 'turns:turn.example.org:0443', server: 'yes' },
    { value: 'TURNS:turn.example.org:443', server: 'yes' },
    { value: 'turns:[2001:db8::1]:5349', server: 'yes' },
    { value: 'turns://turn.example.org:443', server: 'yes' },   // the // form is normalized first
    // The shapes a browser refuses: the server drops them, so the plain TURN relay survives.
    { value: 'turns:', server: 'no' },
    { value: 'turns:turn.example.org:', server: 'no' },
    { value: 'turns:turn.example.org:abc', server: 'no' },
    { value: 'turns:turn.example.org:0', server: 'no' },
    { value: 'turns:turn.example.org:99999', server: 'no' },
    { value: 'turns:turn.example.org:65536', server: 'no' },
    { value: 'turns:turn.example.org:123456', server: 'no' },
    { value: 'turns:[abc]:443', server: 'no' },
    { value: 'turns:turn.example.org:443?foo=bar', server: 'no' },
    { value: 'turns:turn.example.org:443?transport=bogus', server: 'no' },
    { value: 'turns:turn.example.org:443?transport=', server: 'no' },
    { value: 'turns:turn.example.org:443?Transport=tcp', server: 'no' },
    { value: 'turns:turn.example.org:443?', server: 'no' },
    { value: 'turns:turn.example.org:443?transport=tcp&foo=bar', server: 'no' },
    { value: 'turns:turn.example.org:443?transport=tcp&transport=udp', server: 'no' },
    { value: 'turns:turn.example.org:443?transport=tcp&', server: 'no' },
    { value: 'not a url', server: 'no' },
    // A URL a browser takes, but not a TLS one: dropped by policy, not by the browser.
    { value: 'turn:turn.example.org:3478', server: 'policy' },
    { value: 'stun:turn.example.org:3478', server: 'policy' },
];
