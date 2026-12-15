'use strict';
// Happening Now says more (12-15, the owner: "more (recently live … channels, active people … community stats"). On the
// test database: the last day's streams (count, channels, hours), the stream that ended last, the day's follows and the
// week's first-time streamers, leaving out test and banned accounts; and on the page, a card for each, network-wide ones
// wearing a glyph instead of a letter.
//   node --import ./test/helpers/pg-preload.mjs test/home-pulse-more.test.js
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { parseHTML } = require('linkedom');

const ago = (ms) => new Date(Date.now() - ms).toISOString().replace('T', ' ').slice(0, 19);
const H = 3600_000, D = 24 * H;

(async () => {
    const db = require('../server/db/database');
    await db.initDb();
    const raw = db.getDb();
    const user = (id, name, extra = '') => raw.prepare(`INSERT INTO users (id, username, display_name, stream_key${extra ? ', ' + extra : ''}) OVERRIDING SYSTEM VALUE VALUES (?, ?, ?, ?${extra ? ', 1' : ''})`)
        .run(id, name, name[0].toUpperCase() + name.slice(1), name.padEnd(32, 'k'));
    await user(930, 'annpulse');
    await user(931, 'benpulse');
    await user(932, 'cidpulse', 'is_test');
    await user(933, 'deepulse', 'is_banned');
    await user(934, 'evepulse');
    await user(935, 'fayepulse');
    const stream = (id, uid, startedAgo, endedAgo, seconds, peak) => raw.prepare(`INSERT INTO streams (id, user_id, title, category, protocol, is_live, started_at, ended_at, duration_seconds, peak_viewers)
        OVERRIDING SYSTEM VALUE VALUES (?, ?, 'A stream', 'irl', 'rtmp', 0, ?, ?, ?, ?)`).run(id, uid, ago(startedAgo), ago(endedAgo), seconds, peak);
    await stream(9300, 930, 30 * D, 30 * D - H, 3600, 4);       // Ann's first stream, a month ago
    await stream(9301, 930, 3 * H, 2 * H, 3840, 9);             // Ann today: ended 2 h ago, 64 min
    await stream(9302, 931, 2 * D, 2 * D - H, 1800, 2);         // Ben's first stream, two days ago
    await stream(9303, 931, 5 * H, 4 * H, 1800, 3);             // Ben today, ended 4 h ago
    await stream(9304, 932, 1 * H, 0.5 * H, 1800, 50);          // a test account: left out
    await stream(9305, 933, 1 * H, 0.2 * H, 1800, 50);          // a banned account: left out
    const follow = (from, to, whenAgo) => raw.prepare('INSERT INTO follows (follower_id, streamer_id, created_at) VALUES (?, ?, ?)').run(from, to, ago(whenAgo));
    await follow(934, 930, H);
    await follow(934, 931, 2 * H);
    await follow(935, 930, 3 * D);                                // three days ago: not today

    const p = await db.getHomePulse();
    assert.equal(Number(p.streamsDay.streams), 2, 'the last day\'s streams, test and banned accounts left out');
    assert.equal(Number(p.streamsDay.channels), 2);
    assert.equal(Number(p.streamsDay.hours), 1.6, '(3840 + 1800) s');
    assert.equal(p.justWrapped.username, 'annpulse', 'the stream that ended last (not the test account\'s, which ended later)');
    assert.equal(Number(p.justWrapped.seconds), 3840);
    assert.equal(Number(p.justWrapped.peak_viewers), 9);
    assert.equal(Number(p.followsDay.follows), 2, 'the day\'s follows');
    assert.equal(Number(p.followsDay.channels), 2);
    assert.deepEqual(p.newChannels.map((r) => r.username), ['benpulse'], 'first streams this week: Ben, not Ann (a month ago), not the test account');

    // The page: a card for each, network-wide ones with a glyph and no letter.
    const source = fs.readFileSync(path.join(__dirname, '../public/js/app-home.js'), 'utf8');
    const start = source.indexOf('function _renderHomePulse(');
    const end = source.indexOf('/* ── "While you were away"', start);
    const { document } = parseHTML('<div id="home-pulse-section"><div id="pulse-grid"></div></div>');
    const context = { document, window: {}, Intl, Number, String, Math, encodeURIComponent, timeAgo: () => '2h ago' };
    vm.runInNewContext(source.slice(start, end) + '\nthis.render = _renderHomePulse;', context);
    context.render({
        justWrapped: { ...p.justWrapped }, streamsDay: p.streamsDay, followsDay: p.followsDay,
        newChannels: { count: 1, newest: { username: 'benpulse', display_name: 'Benpulse' } },
        chatDay: { messages: 1234, chatters: 17 }, newestFollow: { streamer_username: 'annpulse' },
    });
    const cards = [...document.querySelectorAll('.pulse-fact-card')];
    const text = (k) => { const c = cards.find((x) => x.querySelector('.pulse-kicker').textContent === k); return c ? c.textContent.replace(/\s+/g, ' ') : ''; };
    assert.match(text('JUST WRAPPED'), /Annpulse.*1 h 4 m.*live · ended 2h ago · peak 9 viewers/);
    assert.match(text('STREAMS TODAY'), /2.*1\.6 hours live on 2 channels/);
    assert.match(text('CHAT TODAY'), /1,234.*messages from 17 people/);
    assert.match(text('NEW THIS WEEK'), /Benpulse.*1.*channel went live for the first time/);
    assert.match(text('NEW FOLLOWS TODAY'), /2.*across 2 channels/);
    const follows = cards.find((x) => /NEW FOLLOWS/.test(x.textContent));
    assert.equal(follows.getAttribute('href'), '/@annpulse', 'follows open the newest followed channel');
    for (const k of ['STREAMS TODAY', 'CHAT TODAY', 'NEW FOLLOWS TODAY']) {
        const face = cards.find((x) => x.querySelector('.pulse-kicker').textContent === k).querySelector('.pulse-fact-face');
        assert.ok(face.classList.contains('is-glyph') && face.querySelector('i[data-ov-icon]'), `${k}: a glyph`);
        assert.equal(face.textContent.trim(), '', `${k}: no letter`);
    }
    console.log('home pulse more: the day\'s streams, the last wrap, chat, new channels and follows, each a card');
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
