'use strict';
// Happening Now says more (12-15, the owner: "more (recently live … channels, active people … community stats"). On the
// test database: the last day's streams (count, channels, hours), the stream that ended last, the day's follows and the
// week's first-time streamers, leaving out test and banned accounts; and on the page, a card for each, network-wide ones
// wearing a glyph instead of a letter. 12-16 (the owner: "maybe add new user stats … and more cool metrics"): the week's new
// people, hours watched, busiest hour, longest stream, most days live and the rising channel. 12-16 again (the
// owner: "more cool metrics to this", the plan's five remaining Happening Now stats): clips made (Media's series,
// shaped in buildPulse and carried on the pulse as clipsWeek, drawn here), streams that beat their channel's
// previous best, each beside the week before; first-time chatters from Chat's first-chats count (shaped in
// buildPulse as firstChattersWeek and read through chat-reads, tested in chat-context.test.js; drawn here);
// watching now (Media's liveNow total, shaped in buildPulse as watchingNow, drawn here); and returning viewers
// network-wide (Media's network people, shaped in buildPulse as returningViewers, drawn here).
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

    // 12-16: the week's people and watching. Joined: Eve and Faye this week (Ann and Ben joined a month ago), the test and
    // banned accounts left out; viewer samples this week and the week before; Ann live on two days, Ben's 64-minute stream.
    await raw.prepare(`UPDATE users SET created_at = ? WHERE id IN (930, 931)`).run(ago(30 * D));
    await raw.prepare(`UPDATE users SET created_at = ? WHERE id = 934`).run(ago(2 * D));
    await raw.prepare(`UPDATE users SET created_at = ? WHERE id = 935`).run(ago(1 * D));
    await raw.prepare(`UPDATE users SET created_at = ? WHERE id IN (932, 933)`).run(ago(1 * H));
    await raw.prepare(`UPDATE users SET created_at = ? WHERE id NOT BETWEEN 930 AND 935`).run(ago(60 * D));
    const sample = (whenAgo, viewers) => raw.prepare('INSERT INTO viewer_samples (sampled_at, viewers, live_streams) VALUES (?, ?, 1)').run(ago(whenAgo), viewers);
    await raw.prepare('DELETE FROM viewer_samples').run();
    for (const [w, v] of [[1 * H, 12], [25 * H, 12], [2 * D, 6], [8 * D, 6]]) await sample(w, v);
    await stream(9306, 930, 3 * D, 3 * D - H, 900, 1);        // Ann on a second day this week
    await follow(935, 931, 2 * D);                              // Ben: three new followers this week (Eve, Faye, Ann);
    await follow(930, 931, 4 * D);                              // Ann has two (Eve, Faye)
    await stream(9307, 930, 10 * D, 10 * D - H, 1800, 5);       // Ann ten days ago: peak 5 beat her old best of 4 (the week before)

    // W3-USAGE-02: the week before is compared only when the sampler covered it like this week. One sample in it
    // against three this week is a week the sampler was mostly down: before is null, never a smaller number.
    const unmatched = await db.getHomePulse();
    assert.equal(unmatched.watchedWeek.hours, 2.5);
    assert.equal(unmatched.watchedWeek.before, null, 'a week the sampler mostly missed is not compared');
    await sample(9 * D, 0);
    await sample(10 * D, 0);
    const p = await db.getHomePulse();
    assert.equal(p.newPeople.count, 2, 'Eve and Faye joined this week; the test and banned accounts are not counted');
    assert.equal(p.newPeople.newest.username, 'fayepulse', 'the newest person');
    assert.equal(p.watchedWeek.hours, 2.5, '(12 + 12 + 6) viewers × 5 minutes');
    assert.equal(p.watchedWeek.before, 0.5);
    assert.ok(Number.isInteger(p.busiestHour.hour_utc) && p.busiestHour.viewers === 12, 'the hour most people watch');
    assert.equal(p.longestStream.username, 'annpulse');
    assert.equal(Number(p.longestStream.seconds), 3840);
    assert.equal(p.mostDaysLive.username, 'annpulse');
    assert.ok(Number(p.mostDaysLive.days) >= 2);
    assert.equal(p.risingChannel.username, 'benpulse', 'Ben gained three followers this week, Ann two');
    assert.equal(Number(p.risingChannel.follows), 3);
    assert.equal(p.newPeaks.count, 2, 'Ann today (9 over her old best 5) and Ben today (3 over 2); Ben\'s first stream and the test and banned peaks are left out');
    assert.equal(p.newPeaks.before, 1, 'Ann ten days ago beat her best of 4 with 5');
    assert.equal(p.newPeaks.best.username, 'annpulse');
    assert.equal(Number(p.newPeaks.best.peak), 9);
    assert.equal(Number(p.newPeaks.best.prev_best), 5);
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
    const context = { document, window: {}, Intl, Number, String, Math, Date, encodeURIComponent, timeAgo: () => '2h ago' };
    vm.runInNewContext(source.slice(start, end) + '\nthis.render = _renderHomePulse;', context);
    context.render({
        justWrapped: { ...p.justWrapped }, streamsDay: p.streamsDay, followsDay: p.followsDay,
        newChannels: { count: 1, newest: { username: 'benpulse', display_name: 'Benpulse' } },
        chatDay: { messages: 1234, chatters: 17 }, newestFollow: { streamer_username: 'annpulse' },
        newPeople: p.newPeople, watchedWeek: p.watchedWeek, busiestHour: p.busiestHour, longestStream: p.longestStream,
        mostDaysLive: p.mostDaysLive, risingChannel: p.risingChannel, newPeaks: p.newPeaks, clipsWeek: { count: 5, before: 2 }, firstChattersWeek: { count: 4, before: 2 },
        watchingNow: { count: 7, busiest: { username: 'annpulse', display_name: 'Annpulse' } },
        returningViewers: { count: 5, before: 4, fresh: 7 },
    });
    const cards = [...document.querySelectorAll('.pulse-fact-card')];
    const text = (k) => { const c = cards.find((x) => x.querySelector('.pulse-kicker').textContent === k); return c ? c.textContent.replace(/\s+/g, ' ') : ''; };
    assert.match(text('JUST WRAPPED'), /Annpulse.*1 h 4 m.*live · ended 2h ago · peak 9 viewers/);
    assert.match(text('STREAMS TODAY'), /2.*1\.6 hours live on 2 channels/);
    assert.match(text('CHAT TODAY'), /1,234.*messages from 17 people/);
    assert.match(text('NEW THIS WEEK'), /Benpulse.*1.*channel went live for the first time/);
    assert.match(text('NEW FOLLOWS TODAY'), /2.*across 2 channels/);
    assert.match(text('NEW PEOPLE THIS WEEK'), /Fayepulse.*2.*people joined · newest: Fayepulse/);
    assert.match(text('WATCHED THIS WEEK'), /2\.5.*hours of live watched · up 400% on last week/);
    assert.match(text('BUSIEST HOUR'), /when the most people watch · about 12 viewers/);
    const busiest = cards.find((card) => card.querySelector('.pulse-kicker').textContent === 'BUSIEST HOUR');
    assert.equal(busiest.getAttribute('href'), 'https://openvibe.network/stats#h-live', 'the card opens the public Live stats section');
    assert.match(text('LONGEST STREAM THIS WEEK'), /Annpulse.*1 h 4 m.*“A stream”/);
    assert.match(text('MOST DAYS LIVE'), /Annpulse.*2 of 7.*days live in the last seven/);
    assert.match(text('RISING THIS WEEK'), /Benpulse.*3.*new followers this week/);
    assert.match(text('FIRST-TIME CHATTERS THIS WEEK'), /Chat.*4.*people chatted for the first time · up 100% on last week/);
    assert.match(text('CLIPS MADE THIS WEEK'), /Clips.*5.*clips made · up 150% on last week/);
    assert.match(text('NEW PEAKS THIS WEEK'), /Annpulse.*2.*streams beat their channel's best · biggest yet: 9 viewers · up 100% on last week/);
    assert.match(text('WATCHING NOW'), /Annpulse.*7.*people watching live right now · busiest: Annpulse/);
    assert.match(text('RETURNING VIEWERS THIS WEEK'), /Viewers.*5.*people came back within 30 days · 7 people were new · up 25% on last week/);
    const follows = cards.find((x) => /NEW FOLLOWS/.test(x.textContent));
    assert.equal(follows.getAttribute('href'), '/@annpulse', 'follows open the newest followed channel');
    for (const k of ['STREAMS TODAY', 'CHAT TODAY', 'NEW FOLLOWS TODAY', 'WATCHED THIS WEEK', 'BUSIEST HOUR', 'FIRST-TIME CHATTERS THIS WEEK', 'CLIPS MADE THIS WEEK', 'RETURNING VIEWERS THIS WEEK']) {
        const face = cards.find((x) => x.querySelector('.pulse-kicker').textContent === k).querySelector('.pulse-fact-face');
        assert.ok(face.classList.contains('is-glyph') && face.querySelector('i[data-ov-icon]'), `${k}: a glyph`);
        assert.equal(face.textContent.trim(), '', `${k}: no letter`);
    }
    // W3-USAGE-02: a week is compared only when both are known; a known zero says so; a partial live total is a floor.
    context.render({
        liveNow: { username: 'annpulse', display_name: 'Annpulse', total_viewer_count: 4, viewer_count_complete: false },
        watchedWeek: { hours: 2.5, before: null }, clipsWeek: { count: 5, before: 0 },
        firstChattersWeek: { count: 4 }, returningViewers: { count: 5, before: null, fresh: 0 },
    });
    const again = [...document.querySelectorAll('.pulse-fact-card')];
    const text2 = (k) => { const c = again.find((x) => x.querySelector('.pulse-kicker').textContent === k); return c ? c.textContent.replace(/\s+/g, ' ') : ''; };
    assert.match(text2('LIVE NOW'), /Annpulse.*4.*at least this many watching/, 'a total missing a place is a floor');
    assert.match(text2('WATCHED THIS WEEK'), /2\.5.*hours of live watched$/, 'an unknown week before: no comparison');
    assert.match(text2('CLIPS MADE THIS WEEK'), /clips made · none last week$/, 'a known zero before says so');
    assert.match(text2('FIRST-TIME CHATTERS THIS WEEK'), /chatted for the first time$/);
    assert.match(text2('RETURNING VIEWERS THIS WEEK'), /came back within 30 days$/);
    context.render({ liveNow: { username: 'annpulse', total_viewer_count: 4, viewer_count_complete: true } });
    assert.match(document.querySelector('.pulse-fact-card').textContent, /4.*viewers watching/, 'a complete total reads as the count');

    // The server side (buildPulse): Chat not answering reads as zero messages, so zero is no BUSIEST CHAT card; a week
    // before that Chat or Media did not answer is null, and the week's own count still shows.
    const routes = require('../server/home/routes');
    const reads = require('../server/chat/chat-reads');
    const media = require('../server/media-client');
    db.getHomePulse = async () => ({ liveChannels: [{ stream_id: 9301, viewer_count: 3, username: 'annpulse', display_name: 'Annpulse' }], newChannels: [] });
    require('../server/streaming/viewer-totals').totalsInfoById = async () => new Map();
    reads.windowStats = async () => ({ messages: 0, chatters: 0 });
    reads.firstChats = async ({ until }) => { if (until < Date.now() - 6 * D) throw new Error('Chat down'); return { firsts: 3 }; };
    media.request = async () => ({ total: 4 });
    media.viewLiveNow = async () => null;
    media.viewNetworkPeople = async ({ offsetDays }) => (offsetDays ? null : { total: 3, new: 1, returning: 2 });
    require('../server/home/daily-quest').readDailyQuest = async () => null;
    require('../server/auth/identity-sync').attachSubjects = async () => {};
    const built = await routes._buildPulse();
    assert.equal(built.busiestChat, null, 'zero messages is not a known count: no card');
    assert.deepEqual(built.firstChattersWeek, { count: 3, before: null }, 'the week before unanswered: null, not zero');
    assert.deepEqual(built.clipsWeek, { count: 4, before: null }, 'no prev_total from Media: null, not zero');
    assert.deepEqual(built.returningViewers, { count: 2, before: null, fresh: 1 });
    reads.windowStats = async () => ({ messages: 6, chatters: 2 });
    media.request = async () => ({ total: 4, prev_total: 0 });
    const live = await routes._buildPulse();
    assert.equal(live.busiestChat.messages_per_minute, 6);
    assert.deepEqual(live.clipsWeek, { count: 4, before: 0 }, 'a known zero before stays zero');

    console.log('home pulse more: the day\'s streams, the last wrap, chat, new channels and follows, each a card');
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
