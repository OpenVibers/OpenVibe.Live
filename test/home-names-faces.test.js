'use strict';
// Names and faces on the home (12-15, the owner's shot of Happening Now and Recently Online): the name as the person set
// it ("Alex", not "@alex"), the face is their picture whole (never the initial drawn over it), names wear what their
// people have equipped (effect, hat, badge: openvibe-shared items.js, by each person's network subject), and a Recently
// Online card with nothing of its week to show says something. Seen on production's data with these files
// (live-phone-harness/namesshot.js): "Alex" with a crown, "Maticus" glitching, "moosely" on fire, Nkozi's card with its
// "Late night gossip" slot.
//   node test/home-names-faces.test.js
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..');
const home = fs.readFileSync(path.join(root, 'public/js/app-home.js'), 'utf8');
const features = JSON.parse(fs.readFileSync(path.join(root, 'public/features.json'), 'utf8'));
const identity = require('../server/auth/identity-sync');

(async () => {
    // Happening Now: the display name, the picture as the face, the subject on the name.
    const pulse = home.slice(home.indexOf('function _renderHomePulse('), home.indexOf('/* ── "While you were away" digest'));
    assert.ok(/const name = String\(person\.display_name \|\| person\.username \|\| person\.name \|\| 'OpenVibe'\);/.test(pulse), 'the display name');
    assert.ok(!/'@' \+ person\.username\)?\s*:/.test(pulse) && !/String\(person\.username \? '@'/.test(pulse), 'never "@alex" as the name');
    // 12-20: a picture that fails to load leaves the initial on the person's own tint (home-pulse-face-fallback-chrome)
    assert.ok(/img\.onerror = \(\) => \{ img\.remove\(\); face\.classList\.remove\('has-pic'\); face\.textContent = initial;/.test(pulse) && /\} else \{ face\.textContent = initial;/.test(pulse), 'the initial only without a picture');
    assert.ok(/if \(person\.subject\) label\.dataset\.ovSubject = person\.subject;/.test(pulse) && /homeDecorateNames\(grid\);/.test(pulse));

    // Recently Online: the same, the name on its own line so a hat sits beside it.
    assert.ok(/const name = el\('a', 'streamer-group-name', shown\);/.test(home), 'the display name');
    assert.ok(/if \(s\.subject\) name\.dataset\.ovSubject = s\.subject;/.test(home));
    assert.ok(/const line = el\('span', 'recent-streamer-line'\);\s*line\.append\(name\);/.test(home));
    // Nothing of their week: their channel slots as rows, else the way to the channel.
    assert.ok(/if \(!history\.childElementCount\) \{\s*for \(const ms of \(s\.managed_streams \|\| \[\]\)\.filter\(\(m\) => m && m\.title\)\.slice\(0, 2\)\)/.test(home));
    assert.ok(/el\('a', 'recent-streamer-go', 'Open channel'\)/.test(home));

    // items.js is a feature of its own, loaded the first time names with a subject are on the page.
    const feats = features.features || features;
    assert.deepStrictEqual(feats.items && feats.items.js, ['/shared/items.js']);
    assert.ok(/window\.ov\.load\('items'\)\.then\(run, \(\) => \{\}\)/.test(home));
    assert.ok(!(feats.home.js || []).includes('/shared/items.js'), 'not on the first load');

    // The server: subjects by username, one read, only usr_ subjects, never a throw.
    const db = require('../server/db/database');
    const realAll = db.all;
    let asked = null;
    db.all = async (sql, params) => { asked = { sql, params }; return [{ username: 'Alex', subject_id: 'usr_01KKT9AC60KM7CRTB3WN1Z8P56' }, { username: 'bad', subject_id: 'nope' }]; };
    try {
        const people = [{ username: 'Alex' }, { username: 'bad' }, { username: 'x y' }, null];
        await identity.attachSubjects(people);
        assert.strictEqual(people[0].subject, 'usr_01KKT9AC60KM7CRTB3WN1Z8P56');
        assert.ok(!('subject' in people[1]), 'only a real subject');
        assert.deepStrictEqual(asked.params, ['alex', 'bad'], 'one read, valid usernames only, lowercased');
        assert.ok(/linked_accounts la ON la\.user_id = u\.id AND la\.service = 'network'/.test(asked.sql));
        db.all = async () => { throw new Error('db down'); };
        const p2 = [{ username: 'Alex' }];
        await identity.attachSubjects(p2);
        assert.ok(!p2[0].subject, 'a failed read leaves names plain');
    } finally { db.all = realAll; }
    const routes = fs.readFileSync(path.join(root, 'server/home/routes.js'), 'utf8');
    assert.ok(/attachSubjects\(\[pulse\.topStreamer, pulse\.topFan, pulse\.busiestChat, pulse\.liveNow[,\]]/.test(routes));
    assert.ok(/attachSubjects\(streamers\)/.test(fs.readFileSync(path.join(root, 'server/streaming/routes.js'), 'utf8')));
    console.log('home names: display names, whole faces, equipped looks by subject, quiet cards say something');
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
