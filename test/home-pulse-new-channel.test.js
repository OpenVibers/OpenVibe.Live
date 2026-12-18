'use strict';
// Happening Now's most-followed new channel (plan-views-analytics-1216, Happening Now stats): among channels that went
// live for the first time in the last seven days, the one with the most followers — not an older channel that gained
// more this week (that is RISING THIS WEEK), not a test or banned account, and no card when no new channel has a
// follower. The home page draws the card with the channel's name and follower count linking to its channel.
//   node --import ./test/helpers/pg-preload.mjs test/home-pulse-new-channel.test.js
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
    await user(990, 'oldstar');
    await user(991, 'newstar');
    await user(992, 'newsecond');
    await user(993, 'newzero');
    await user(994, 'testnew', 'is_test');
    await user(995, 'bannednew', 'is_banned');
    for (const id of [996, 997, 998, 999]) await user(id, `fan${id}`);
    const stream = (id, uid, startedAgo, endedAgo, seconds) => raw.prepare(`INSERT INTO streams (id, user_id, title, category, protocol, is_live, started_at, ended_at, duration_seconds, peak_viewers)
        OVERRIDING SYSTEM VALUE VALUES (?, ?, 'A stream', 'irl', 'rtmp', 0, ?, ?, ?, 1)`).run(id, uid, ago(startedAgo), ago(endedAgo), seconds);
    await stream(9900, 990, 30 * D, 30 * D - H, 3600);       // oldstar: first stream a month ago
    await stream(9901, 991, 2 * D, 2 * D - H, 1800);          // newstar: first stream two days ago
    await stream(9906, 991, 1 * D, 1 * D - H, 900);           // and a second stream: follower count must not multiply
    await stream(9902, 992, 4 * D, 4 * D - H, 1800);          // newsecond: first stream four days ago
    await stream(9903, 993, 1 * D, 1 * D - H, 1800);          // newzero: no followers
    await stream(9904, 994, 1 * D, 1 * D - H, 1800);          // test account with followers: left out
    await stream(9905, 995, 1 * D, 1 * D - H, 1800);          // banned account with followers: left out
    const follow = (from, to, whenAgo) => raw.prepare('INSERT INTO follows (follower_id, streamer_id, created_at) VALUES (?, ?, ?)').run(from, to, ago(whenAgo));
    for (const [i, fan] of [996, 997, 998, 999].entries()) {
        await follow(fan, 990, (i + 1) * H);                 // oldstar: 4 followers this week (RISING THIS WEEK)
        await follow(fan, 994, (i + 1) * H);                 // test account: 4 (must be left out)
        await follow(fan, 995, (i + 1) * H);                 // banned account: 4 (must be left out)
    }
    await follow(996, 991, 1 * H); await follow(997, 991, 2 * D);   // newstar: 2 followers
    await follow(998, 992, 1 * D);                                  // newsecond: 1 follower

    const p = await db.getHomePulse();
    assert.equal(p.risingChannel.username, 'oldstar', 'the older channel had the most new followers this week');
    assert.equal(p.mostFollowedNewChannel.username, 'newstar', 'the most-followed channel that went live for the first time this week');
    assert.equal(p.mostFollowedNewChannel.display_name, 'Newstar');
    assert.equal(p.mostFollowedNewChannel.follows, 2, 'all its followers, as a number');
    assert.ok(p.mostFollowedNewChannel.first_at, 'carries when it first went live');

    // The page: the card's kicker, name, follower count, context and link; no card without the pulse field.
    const source = fs.readFileSync(path.join(__dirname, '../public/js/app-home.js'), 'utf8');
    const start = source.indexOf('function _renderHomePulse(');
    const end = source.indexOf('/* ── "While you were away"', start);
    const { document } = parseHTML('<div id="home-pulse-section"><div id="pulse-grid"></div></div>');
    const context = { document, window: {}, Intl, Number, String, Math, Date, encodeURIComponent, timeAgo: () => '2d ago' };
    vm.runInNewContext(source.slice(start, end) + '\nthis.render = _renderHomePulse;', context);
    context.render({ mostFollowedNewChannel: p.mostFollowedNewChannel });
    const cards = [...document.querySelectorAll('.pulse-fact-card')];
    assert.equal(cards.length, 1, 'one card');
    const card = cards[0];
    assert.equal(card.querySelector('.pulse-kicker').textContent, 'MOST-FOLLOWED NEW CHANNEL');
    assert.match(card.textContent.replace(/\s+/g, ' '), /Newstar.*2.*followers · went live for the first time this week/);
    assert.equal(card.getAttribute('href'), '/@newstar', 'opens the new channel');
    document.getElementById('pulse-grid').replaceChildren();
    context.render({ mostFollowedNewChannel: null });
    assert.equal(document.querySelectorAll('.pulse-fact-card').length, 0, 'no card when no new channel has followers');
    console.log('home pulse new channel: the most-followed channel first live this week, excluding older, test and banned channels');
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
