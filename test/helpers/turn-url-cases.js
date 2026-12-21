'use strict';
/**
 * The TURN_TLS_URL shapes, with what a browser makes of them (measured in headless Chromium) and
 * what the server does with them: 'yes' the server keeps the URL, 'no' it drops it because a
 * browser would refuse it, 'policy' it drops it because it is not a turns: URL at all. 'raw' is
 * what a browser makes of the value as it is written here.
 */
module.exports = [
    // The shapes a browser takes: the server keeps them.
    { value: 'turns:turn.example.org:5349', server: 'yes', raw: true },
    { value: 'turns:turn.example.org:443?transport=tcp', server: 'yes', raw: true },
    { value: 'turns:turn.example.org:443?transport=udp', server: 'yes', raw: true },
    { value: 'turns:turn.example.org:443?transport=TCP', server: 'yes', raw: true },
    { value: 'turns:turn.example.org', server: 'yes', raw: true },
    { value: 'turns:turn.example.org:65535', server: 'yes', raw: true },
    { value: 'turns:turn.example.org:0443', server: 'yes', raw: true },
    { value: 'TURNS:turn.example.org:443', server: 'yes', raw: true },
    { value: 'turns:[2001:db8::1]:5349', server: 'yes', raw: true },
    { value: 'turns://turn.example.org:443', server: 'yes', raw: false },   // the // form is normalized first
    // The shapes a browser refuses: the server drops them, so the plain TURN relay survives.
    { value: 'turns:', server: 'no', raw: false },
    { value: 'turns:turn.example.org:', server: 'no', raw: false },
    { value: 'turns:turn.example.org:abc', server: 'no', raw: false },
    { value: 'turns:turn.example.org:0', server: 'no', raw: false },
    { value: 'turns:turn.example.org:99999', server: 'no', raw: false },
    { value: 'turns:turn.example.org:65536', server: 'no', raw: false },
    { value: 'turns:turn.example.org:123456', server: 'no', raw: false },
    { value: 'turns:[abc]:443', server: 'no', raw: false },
    { value: 'turns:turn.example.org:443?foo=bar', server: 'no', raw: false },
    { value: 'turns:turn.example.org:443?transport=bogus', server: 'no', raw: false },
    { value: 'turns:turn.example.org:443?transport=', server: 'no', raw: false },
    { value: 'turns:turn.example.org:443?Transport=tcp', server: 'no', raw: false },
    { value: 'turns:turn.example.org:443?', server: 'no', raw: false },
    { value: 'turns:turn.example.org:443?transport=tcp&foo=bar', server: 'no', raw: false },
    { value: 'turns:turn.example.org:443?transport=tcp&transport=udp', server: 'no', raw: false },
    { value: 'turns:turn.example.org:443?transport=tcp&', server: 'no', raw: false },
    { value: 'not a url', server: 'no', raw: false },
    // A URL a browser takes, but not a TLS one: dropped by policy, not by the browser.
    { value: 'turn:turn.example.org:3478', server: 'policy', raw: true },
    { value: 'stun:turn.example.org:3478', server: 'policy', raw: true },
];
