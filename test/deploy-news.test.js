'use strict';
const assert = require('node:assert/strict');
const { visitorSubject, visibleCommits, onlyWorkshopFiles } = require('../public/js/deploy-news');
const fixture = require('./fixtures/deploy-news-main-60.json');
assert.equal(fixture.main, '015277e2b1e626087e8ac3164ea96382e6e7ec77');
assert.equal(fixture.commits.length, 60);
for (const c of fixture.commits) assert.equal(visitorSubject(c.subject, c.files), c.expected, c.sha.slice(0, 7) + ' ' + c.subject);
for (const subject of ['CI: pin actions (#9)', 'test: fixed fixture', 'Main branch is red: repair test', 'Refactor the helpers',
    'README: update usage', 'Update the lockfile', 'Revert "Test: add fixture" (#8)', 'openvibe-sdk v0.256.0 (was v0.254.0)'])
    assert.equal(visitorSubject(subject), null, subject);
assert.equal(visitorSubject('Revert "Live: a channel opens faster" (#3)', null, new Set()), null, 'known never announced');
assert.equal(visitorSubject('Revert "Live: a channel opens faster" (#3)', null, new Set(['a channel opens faster'])), 'Revert "Live: a channel opens faster"');
assert.equal(visitorSubject('Live: the camera test is now a button (#42)'), 'The camera test is now a button');
assert.equal(visitorSubject('Documentation page loads faster'), 'Documentation page loads faster');
assert.equal(visitorSubject('Live: a change (#2)', ['test/fixture.js', '.github/workflows/check.yml']), null);
assert.equal(visitorSubject('Live: a change (#2)', ['test/fixture.js', 'public/js/chat.js']), 'A change');
assert.equal(visitorSubject('Live: a change (#2)', ['package-lock.json']), null);
assert.equal(visitorSubject('Live: a change (#2)', []), 'A change', 'unavailable file list is not a negative result');
assert.equal(onlyWorkshopFiles([{ filename: 'docs/new.md', previous_filename: 'public/ui.js' }]), false);
// A change behind an operator's switch is not news before the switch is turned; a setting people have themselves is (12-29).
for (const subject of ["Live player: the shared player's buttons over Live's picture, behind LIVE_SHARED_PLAYER (off by default) (#2120)",
    'Media plane step 2: a WebRTC recording goes on while Live restarts (#2123)', 'Restreams go on while Live restarts (still off)', 'New overlay (switched off for now) (#7)'])
    assert.equal(visitorSubject(subject), null, subject);
assert.equal(visitorSubject('--help (#2132)'), null, 'a flag is no news');
for (const subject of ['Chat: a ping for replies, off by default', 'The camera light goes out when it is switched off', 'Streams go on while Live restarts', 'The chat stays behind the video'])
    assert.equal(visitorSubject(subject), subject);
const long = 'Live: ' + 'camera opens faster '.repeat(10) + '(#99)';
const clipped = visitorSubject(long);
assert.ok(Array.from(clipped).length <= 120 && clipped.endsWith('…') && /(?:camera|opens|faster)…$/.test(clipped));
assert.equal(visitorSubject('x'.repeat(130)), null, 'no partial long token is shown');
const raw = [{ hash: 'a', subject: 'Live: hello (#1)' }, { hash: 'a', subject: 'Live: duplicate (#2)' }, { hash: 'b', subject: 'CI: no' }];
assert.deepEqual(visibleCommits(raw).map(c => c.subject), ['Hello']);
assert.equal(raw[0].subject, 'Live: hello (#1)');
console.log('deploy-news: 60 pinned main subjects and explicit boundary cases passed');
