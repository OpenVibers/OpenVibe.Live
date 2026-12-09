/**
 * openvibe-shared's account menu and Network's wallet ("Open the packs") link to openvibe.live/#vibes. Once the sign-in
 * is known, Live opens the shared Wallet for that link, once: the hash goes, so a reload does not open it again. A
 * guest signs in first and comes back to it (12-08, the config agent's walk: a signed-out visitor got the plain feed).
 *
 *   node test/vibes-hash.test.js
 */
'use strict';
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const src = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'app.js'), 'utf8');
const start = src.indexOf('function openVibesLink()');
assert.ok(start > 0, 'app.js has openVibesLink');
const block = src.slice(start, src.indexOf('\n}\n', start) + 3) + '\nopenVibesLink();';
assert.ok(/onAuthChange\(\);\n\s+openVibesLink\(\);/.test(src), 'it runs right after the sign-in is known');
assert.ok(!fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'vibes.js'), 'utf8').includes("location.hash !== '#vibes'"), 'one handler, not two');

function run(hash, currentUser) {
    const opened = [];
    const went = [];
    const env = {
        currentUser,
        location: { hash, pathname: '/@alex', search: '?x=1', assign: (url) => went.push(url) },
        history: { state: null, replaceState: (s, t, url) => went.push(url) },
        window: { OpenVibeNavbar: { openWallet: () => opened.push('wallet') } },
    };
    // eslint-disable-next-line no-new-func
    new Function(...Object.keys(env), block)(...Object.values(env));
    return { opened, went };
}

const alex = { username: 'alex' };
assert.deepStrictEqual(run('#vibes', alex), { opened: ['wallet'], went: ['/@alex?x=1'] }, 'signed in: the Wallet opens and the hash goes');
assert.deepStrictEqual(run('#vibes', null), { opened: [], went: ['/api/auth/sso/login?next=%2F%23vibes'] }, 'a guest signs in and comes back to it');
assert.deepStrictEqual(run('', alex), { opened: [], went: [] }, 'nothing otherwise');
assert.deepStrictEqual(run('#chat', null), { opened: [], went: [] });
console.log('vibes hash: all checks passed');
