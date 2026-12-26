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
    // A sampled week: the sampler's five-minute rows, `n` of them back from `fromMin` minutes ago, each with `viewers`.
    const WEEK = 7 * 24 * 12, WEEK_MIN = 7 * 24 * 60;
    const grid = (fromMin, n, viewers) => raw.prepare(`INSERT INTO viewer_samples (sampled_at, viewers, live_streams)
        SELECT to_char(timezone('UTC', now()) - make_interval(mins => g * 5 + ${fromMin}), 'YYYY-MM-DD HH24:MI:SS'), ${viewers}, 1
        FROM generate_series(0, ${n - 1}) g`).run();
    const watchedWith = async (now, before) => {
        await raw.prepare('DELETE FROM viewer_samples').run();
        await grid(1, now, 1);
        await grid(WEEK_MIN + 1, before.n, before.viewers);
        return (await db.getHomePulse()).watchedWeek;
    };
    // W3-USAGE-02 review (1): the weeks compare only when the sampler covered each. A day's outage this week with the
    // same viewers is fewer samples, not "down 14%"; two weeks of one sampled hour each are not compared either.
    let w = await watchedWith(WEEK - 288, { n: WEEK, viewers: 1 });
    assert.equal(w.hours, 144, 'six sampled days of one viewer');
    assert.equal(w.before, null, 'a week missing a day is not compared with a full one');
    // home-pulse-more::partial-week-floor: a day the sampler missed is unknown, not a day nobody watched, so the week's
    // hours are a floor (complete false) and the page says "at least".
    assert.equal(w.complete, false, 'partial-week-floor: a week missing a day is a floor');
    w = await watchedWith(12, { n: 12, viewers: 1 });
    assert.equal(w.hours, 1);
    assert.equal(w.before, null, 'one sampled hour in each week is not a comparison');
    w = await watchedWith(WEEK, { n: WEEK, viewers: 0 });
    assert.deepEqual(w, { hours: 168, before: 0, complete: true }, 'a fully sampled week with nobody watching is a measured zero');
    w = await watchedWith(WEEK, { n: WEEK, viewers: 2 });
    assert.deepEqual(w, { hours: 168, before: 336, complete: true }, 'two fully sampled weeks compare');
    // home-pulse-more::distinct-slots (W3-USAGE-02 review C1): coverage is distinct five-minute slots, not rows. A
    // restart samples again at once: 1,728 sampled slots and 288 repeats in them are 2,016 rows but a week missing a day.
    await raw.prepare('DELETE FROM viewer_samples').run();
    await grid(1, WEEK - 288, 1);
    await raw.prepare(`INSERT INTO viewer_samples (sampled_at, viewers, live_streams)
        SELECT sampled_at, viewers, live_streams FROM viewer_samples ORDER BY sampled_at DESC LIMIT 288`).run();
    await grid(WEEK_MIN + 1, WEEK, 1);
    const rows = await db.get(`SELECT COUNT(*)::int AS n FROM viewer_samples WHERE sampled_at >= datetime('now','-7 days')`);
    assert.equal(rows.n, WEEK, 'the week has a full week of rows');
    assert.equal((await db.getHomePulse()).watchedWeek.before, null, 'distinct-slots: 1,728 slots and 288 repeats are not a covered week');
    // home-pulse-more::repeats-weigh-once: the hours count each five-minute slot once, as the coverage does. Two fully
    // sampled weeks of one viewer, this one with 60 restarts that sampled again inside a slot, are the same week: the
    // repeats are not 5 more hours and "up 3% on last week".
    await raw.prepare('DELETE FROM viewer_samples').run();
    await grid(1, WEEK, 1);
    await raw.prepare(`INSERT INTO viewer_samples (sampled_at, viewers, live_streams)
        SELECT sampled_at, viewers, live_streams FROM viewer_samples ORDER BY sampled_at DESC LIMIT 60`).run();
    await grid(WEEK_MIN + 1, WEEK, 1);
    assert.deepEqual((await db.getHomePulse()).watchedWeek, { hours: 168, before: 168, complete: true }, 'repeats-weigh-once: a repeat in a slot is not more watching');

    await raw.prepare('DELETE FROM viewer_samples').run();
    await grid(1, WEEK, 0);
    await grid(WEEK_MIN + 1, WEEK, 0);
    for (const [w, v] of [[1 * H, 12], [25 * H, 12], [2 * D, 6], [8 * D, 6]]) {
        await raw.prepare(`DELETE FROM viewer_samples WHERE floor(extract(epoch FROM ov_ts(sampled_at)) / 300) = floor(extract(epoch FROM ov_ts(?::text)) / 300)`).run(ago(w));
        await sample(w, v);
    }
    await stream(9306, 930, 3 * D, 3 * D - H, 900, 1);        // Ann on a second day this week
    await follow(935, 931, 2 * D);                              // Ben: three new followers this week (Eve, Faye, Ann);
    await follow(930, 931, 4 * D);                              // Ann has two (Eve, Faye)
    await stream(9307, 930, 10 * D, 10 * D - H, 1800, 5);       // Ann ten days ago: peak 5 beat her old best of 4 (the week before)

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
        priorsVerified: true,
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
    assert.match(text('JUST WRAPPED'), /Annpulse.*1 h 4 m.*ended 2h ago · peak 9 viewers/);
    assert.match(text('STREAMS TODAY'), /2.*1\.6 hours live on 2 channels/);
    assert.match(text('CHAT TODAY'), /1,234.*messages from 17 people/);
    assert.match(text('NEW THIS WEEK'), /Benpulse.*1.*channel went live for the first time/);
    assert.match(text('NEW FOLLOWS TODAY'), /2.*across 2 channels/);
    assert.match(text('NEW PEOPLE THIS WEEK'), /Fayepulse.*2.*people joined · newest: Fayepulse/);
    assert.match(text('WATCHED THIS WEEK'), /2\.5.*hours of live watched · up 400% on last week/);
    assert.doesNotMatch(text('WATCHED THIS WEEK'), /at least/, 'partial-week-floor: a covered week is the count');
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
        priorsVerified: true,
        liveNow: { username: 'annpulse', display_name: 'Annpulse', total_viewer_count: 4, viewer_count_complete: false },
        watchedWeek: { hours: 2.5, before: null }, clipsWeek: { count: 5, before: 0 },
        firstChattersWeek: { count: 4 }, returningViewers: { count: 5, before: null, fresh: 0 },
    });
    const again = [...document.querySelectorAll('.pulse-fact-card')];
    const text2 = (k) => { const c = again.find((x) => x.querySelector('.pulse-kicker').textContent === k); return c ? c.textContent.replace(/\s+/g, ' ') : ''; };
    assert.match(text2('LIVE NOW'), /Annpulse.*4.*at least this many watching/, 'a total missing a place is a floor');
    assert.match(text2('WATCHED THIS WEEK'), /2\.5.*hours of live watched$/, 'an unknown week before: no comparison');
    assert.match(text2('WATCHED THIS WEEK'), /at least this many hours of live watched$/, 'partial-week-floor: a week the sampler did not cover is a floor');
    assert.match(text2('CLIPS MADE THIS WEEK'), /clips made · none last week$/, 'a known zero before says so');
    assert.match(text2('FIRST-TIME CHATTERS THIS WEEK'), /chatted for the first time$/);
    assert.match(text2('RETURNING VIEWERS THIS WEEK'), /came back within 30 days$/);
    context.render({ liveNow: { username: 'annpulse', total_viewer_count: 4, viewer_count_complete: true } });
    assert.match(document.querySelector('.pulse-fact-card').textContent, /4.*viewers watching/, 'a complete total reads as the count');
    // W3-USAGE-02 review (4): the totals read failing leaves the stored native count with no complete mark: a floor.
    context.render({ liveNow: { username: 'annpulse', viewer_count: 7 } });
    assert.match(document.querySelector('.pulse-fact-card').textContent, /7.*at least this many watching/, 'an unconfirmed count is a floor');
    // (2) A pulse stored before priors were verified (the page's localStorage copy, a cached response) may carry an
    // unknown week before as 0: none of its weeks is compared, cold, warm or offline.
    context.render({ clipsWeek: { count: 5, before: 0 }, returningViewers: { count: 5, before: 4, fresh: 0 }, firstChattersWeek: { count: 4, before: 0 } });
    const legacy = [...document.querySelectorAll('.pulse-fact-card')].map((c) => c.textContent.replace(/\s+/g, ' '));
    assert.equal(legacy.length, 3);
    assert.ok(legacy.every((t) => !/last week/.test(t)), 'an unverified before is never "none last week" or a percentage: ' + legacy.join(' | '));
    // (3) Eight messages in the last hour is a chat, not a rate rounded to zero.
    context.render({ busiestChat: { username: 'annpulse', display_name: 'Annpulse', messages: 8, messages_per_minute: 0, window: 'last hour' } });
    assert.match(document.querySelector('.pulse-fact-card').textContent.replace(/\s+/g, ' '), /BUSIEST CHAT.*8.*messages in the last hour/);
    context.render({ busiestChat: { username: 'annpulse', messages: 0, messages_per_minute: 0, window: 'last hour' } });
    assert.equal(document.querySelectorAll('.pulse-fact-card').length, 0, 'a quiet chat (an old cached zero) is no card');
    // ::common-window-low-count (C2): the last hour's card is its actual count, not the rate rounded to a whole minute.
    for (const n of [40, 59]) {
        context.render({ busiestChat: { username: 'annpulse', messages: n, messages_per_minute: 1, window: 'last hour' } });
        const t = document.querySelector('.pulse-fact-card').textContent.replace(/\s+/g, ' ');
        assert.match(t, new RegExp(`BUSIEST CHAT.*${n}.*messages in the last hour`), `common-window-low-count: ${n} in the hour: ${t}`);
        assert.doesNotMatch(t, /a minute/, `common-window-low-count: ${n} in the hour is no rounded minute`);
    }
    context.render({ busiestChat: { username: 'annpulse', messages_per_minute: 1, window: 'last hour' } });
    assert.equal(document.querySelectorAll('.pulse-fact-card').length, 0, 'an hour with no count (a stored pulse) is no card');

    // The server side (buildPulse): only counts their source answered are shown or compared; unknown is never a zero.
    const routes = require('../server/home/routes');
    const reads = require('../server/chat/chat-reads');
    const chatClient = require('../server/chat/chat-client');
    const media = require('../server/media-client');
    const totals = require('../server/streaming/viewer-totals');
    const realFirstChats = reads.firstChats;
    const realKnownWindowStats = reads.knownWindowStats;
    const ann = { stream_id: 9301, viewer_count: 3, username: 'annpulse', display_name: 'Annpulse' };
    const ben = { stream_id: 9303, viewer_count: 2, username: 'benpulse', display_name: 'Benpulse' };
    let liveChannels = [ann];
    db.getHomePulse = async () => ({ liveChannels: liveChannels.map((c) => ({ ...c })), newChannels: [] });
    const realTotalsInfoById = totals.totalsInfoById;
    totals.totalsInfoById = async () => new Map();
    // Chat's per-stream answers: `minute` and `hour` per stream id, a number or null (no answer).
    let chat = {};
    reads.knownWindowStats = async ({ since, streamId }) => {
        const v = (chat[streamId] || {})[Date.now() - since > 120_000 ? 'hour' : 'minute'];
        return v == null ? null : { messages: v, chatters: 1 };
    };
    reads.firstChats = async ({ until }) => { if (until < Date.now() - 6 * D) throw new Error('Chat down'); return { firsts: 3 }; };
    media.request = async () => ({ total: 4 });
    media.viewLiveNow = async () => null;
    media.viewNetworkPeople = async ({ offsetDays }) => (offsetDays ? null : { total: 3, new: 1, returning: 2 });
    require('../server/home/daily-quest').readDailyQuest = async () => null;
    require('../server/auth/identity-sync').attachSubjects = async () => {};
    chat = { 9301: { minute: 0, hour: 0 } };
    const built = await routes._buildPulse();
    assert.equal(built.busiestChat, null, 'a quiet chat is no card');
    assert.equal(built.priorsVerified, true, 'the pulse says its weeks before are verified');
    assert.deepEqual(built.firstChattersWeek, { count: 3, before: null }, 'the week before unanswered: null, not zero');
    assert.deepEqual(built.clipsWeek, { count: 4, before: null }, 'no prev_total from Media: null, not zero');
    assert.deepEqual(built.returningViewers, { count: 2, before: null, fresh: 1 });
    chat = { 9301: { minute: 6, hour: 40 } };
    media.request = async () => ({ total: 4, prev_total: 0 });
    const live = await routes._buildPulse();
    assert.equal(live.busiestChat.messages_per_minute, 6);
    assert.equal(live.busiestChat.window, 'now');
    assert.deepEqual(live.clipsWeek, { count: 4, before: 0 }, 'a known zero before stays zero');

    // W3-USAGE-02 review (3): positive, zero and unknown are three answers. Eight confirmed messages in the last hour
    // is a card (it rounds to 0 a minute); Chat not answering is none; nor is a busiest named past a channel it did
    // not answer for.
    chat = { 9301: { minute: 0, hour: 8 } };
    let b = (await routes._buildPulse()).busiestChat;
    assert.equal(b && b.username, 'annpulse', 'eight messages last hour is a busy chat');
    assert.equal(b.messages, 8);
    assert.equal(b.window, 'last hour');
    chat = { 9301: { minute: null, hour: null } };
    assert.equal((await routes._buildPulse()).busiestChat, null, 'Chat not answering is no card');
    liveChannels = [ann, ben];
    chat = { 9301: { minute: 0, hour: 8 }, 9303: { minute: null, hour: null } };
    assert.equal((await routes._buildPulse()).busiestChat, null, 'a channel Chat did not answer for might be the busiest');
    chat = { 9301: { minute: 0, hour: 8 }, 9303: { minute: 0, hour: 20 } };
    b = (await routes._buildPulse()).busiestChat;
    assert.equal(b.username, 'benpulse', 'the busier of two quiet hours');
    assert.equal(b.messages, 20);
    // ::common-window-low-count (C2): every channel is ranked over one window Chat confirmed for all of them, never one
    // channel's last minute against another's last hour, and the hour's card carries the hour's count.
    const asked = [];
    const countingReads = reads.knownWindowStats;
    reads.knownWindowStats = async (o) => { asked.push(o); return countingReads(o); };
    chat = { 9301: { minute: null, hour: 40 }, 9303: { minute: 2, hour: 59 } };
    b = (await routes._buildPulse()).busiestChat;
    assert.equal(b.username, 'benpulse', 'common-window-low-count: no minute for one channel, so both by the hour');
    assert.equal(b.window, 'last hour');
    assert.equal(b.messages, 59, 'common-window-low-count: the hour\'s actual count');
    const hourAsks = asked.filter((o) => Date.now() - o.since > 120_000);
    assert.equal(hourAsks.length, 2);
    assert.equal(new Set(hourAsks.map((o) => o.since)).size, 1, 'common-window-low-count: one window for every channel');
    chat = { 9301: { minute: 1, hour: 1 }, 9303: { minute: 0, hour: 90 } };
    b = (await routes._buildPulse()).busiestChat;
    assert.deepEqual([b.username, b.window, b.messages], ['annpulse', 'now', 1], 'common-window-low-count: both confirmed for the minute, ranked by the minute');
    chat = { 9301: { minute: 0, hour: 40 }, 9303: { minute: 0, hour: 0 } };
    b = (await routes._buildPulse()).busiestChat;
    assert.deepEqual([b.username, b.window, b.messages], ['annpulse', 'last hour', 40], 'common-window-low-count: 40 in the hour');
    assert.ok(b.messages_per_minute < 1, 'an older page reads the hour as a rate under one a minute, not 1');
    reads.knownWindowStats = countingReads;
    liveChannels = [ann];
    // Through chat-reads, against Chat's client: its whole-number answer, zero included, is a count; no answer, a
    // failure, or a null/missing count is null. windowStats still fills zeros in for its other callers, and what it
    // cached is never read back as Chat's.
    const realAvailable = chatClient.available, realReadStats = chatClient.readStats, realReadFirstChats = chatClient.readFirstChats;
    let statsReply, firstsReply;
    chatClient.available = () => true;
    chatClient.readStats = async () => { if (statsReply instanceof Error) throw statsReply; return statsReply; };
    chatClient.readFirstChats = async ({ until }) => (until < Date.now() - 6 * D ? firstsReply : { firsts: 3 });
    const win = { since: Date.now() - 3600_000, streamId: 9301 };
    const knownWith = async (reply) => { statsReply = reply; reads._reset(); return realKnownWindowStats(win); };
    assert.deepEqual(await knownWith({ messages: 8, chatters: 3 }), { messages: 8, chatters: 3 });
    assert.deepEqual(await knownWith({ messages: 0, chatters: 0 }), { messages: 0, chatters: 0 }, 'a measured zero stays zero');
    assert.equal(await knownWith({ messages: null, chatters: 0 }), null, 'a null count is no answer');
    assert.equal(await knownWith({}), null, 'a missing count is no answer');
    assert.equal(await knownWith(new Error('Chat down')), null, 'Chat down with nothing kept is no answer');
    statsReply = { messages: null }; reads._reset();
    assert.deepEqual(await reads.windowStats(win), { messages: 0, chatters: 0 }, 'windowStats still answers zero for its callers');
    assert.equal(await realKnownWindowStats(win), null, 'and its zero is not read back as Chat\'s');
    chatClient.available = () => false; reads._reset();
    assert.equal(await realKnownWindowStats(win), null, 'outside chat mode there is no answer');
    chatClient.available = () => true;
    // (2) A null or missing first-chats count the week before is no answer: the card has no comparison.
    reads.firstChats = realFirstChats;
    for (const reply of [{ firsts: null }, {}, { firsts: '' }]) {
        firstsReply = reply; reads._reset();
        assert.equal(await reads.firstChats({ since: Date.now() - 14 * D, until: Date.now() - 7 * D }), null, `first-chats ${JSON.stringify(reply)} is no answer`);
        assert.deepEqual((await routes._buildPulse()).firstChattersWeek, { count: 3, before: null }, `the week before ${JSON.stringify(reply)}: null, not zero`);
    }
    firstsReply = { firsts: 0 }; reads._reset();
    assert.deepEqual((await routes._buildPulse()).firstChattersWeek, { count: 3, before: 0 }, 'a measured zero the week before stays zero');
    // Warm, then an answer with no count, then offline: the kept count is Chat's own, never replaced by a zero.
    chatClient.readFirstChats = async ({ until }) => { if (until >= Date.now() - 6 * D) return { firsts: 3 }; if (firstsReply instanceof Error) throw firstsReply; return firstsReply; };
    firstsReply = { firsts: 2 }; reads._reset();
    assert.equal((await routes._buildPulse()).firstChattersWeek.before, 2, 'warm: Chat\'s answer');
    reads._age(20_000);
    firstsReply = { firsts: null };
    assert.equal((await routes._buildPulse()).firstChattersWeek.before, 2, 'an answer with no count: the last good answer, never a zero');
    reads._age(20_000);
    firstsReply = new Error('Chat down');
    assert.equal((await routes._buildPulse()).firstChattersWeek.before, 2, 'offline: the last good answer, not a zero');
    reads._reset();
    assert.equal((await routes._buildPulse()).firstChattersWeek.before, null, 'cold and offline: no answer, no comparison');
    firstsReply = { firsts: 5 };
    reads._reset();
    assert.equal((await routes._buildPulse()).firstChattersWeek.before, 5, 'recovered: Chat\'s answer again');
    chatClient.available = realAvailable; chatClient.readStats = realReadStats; chatClient.readFirstChats = realReadFirstChats;
    reads._reset();

    // (4) The totals read failing: the stored native count is a floor, not the exact number.
    totals.totalsInfoById = async () => { throw new Error('totals down'); };
    const failed = await routes._buildPulse();
    assert.equal(failed.liveNow.viewer_count, 3);
    assert.equal(failed.liveNow.viewer_count_complete, false, 'no place confirmed: a floor');
    totals.totalsInfoById = async () => new Map([[9301, { native: 3, external: 0, ai: 0, total: 3, complete: true }]]);
    assert.equal((await routes._buildPulse()).liveNow.viewer_count_complete, true, 'every place reported: the count');
    // home-pulse-more::rs-unknown (W3-USAGE-02 review): through the real totals, a stream restreaming to RobotStreamer
    // whose count has not come back in two minutes (RobotStreamer failing or slow) is not every place counted: the card
    // says "at least", and says the count again once RobotStreamer answers.
    const rs = require('../server/integrations/robotstreamer-service');
    require('../server/streaming/restream-manager').getExternalViewerCountsForUser = async () => ({ total: 0, breakdown: [] });
    require('../server/streaming/broadcast-server').getViewerCount = () => 0;
    const rsStartedAt = new Date(Date.now() - 60_000);
    db.getLiveStreams = async () => [{ id: 9301, user_id: 930, managed_stream_id: 1, viewer_count: 3, started_at: rsStartedAt }];
    totals.totalsInfoById = realTotalsInfoById;
    rs.chatBridges = new Map([[9301, {}]]);
    rs._activePublish = new Set();
    rs._rsViewerCounts.set('930:1', { count: 9, fetchedAt: Date.now() - 5 * 60_000 });
    const liveText = async () => { context.render(await routes._buildPulse()); return document.querySelector('.pulse-fact-card').textContent.replace(/\s+/g, ' '); };
    assert.match(await liveText(), /LIVE NOW.*3.*at least this many watching/, 'rs-unknown: RobotStreamer silent, the total is a floor');
    rs.setRsViewerCount(930, 9, 1);
    assert.match(await liveText(), /LIVE NOW.*12.*at least this many watching/, 'rs-unknown: a count not measured for this broadcast is a floor');
    // A count is verified only when it was measured for this broadcast and the slot's saved robot (#1669).
    const realIntegrationForStream = rs.getIntegrationForStream;
    rs.getIntegrationForStream = async () => ({ enabled: true, token: 'pulse-fixture', robot_id: '77' });
    rs.setRsViewerCount(930, 9, 1, { streamId: 9301, sampledAt: Date.now(), count: 9, token: 'pulse-fixture', robotId: '77' });
    assert.match(await liveText(), /LIVE NOW.*12.*viewers watching/, 'rs-unknown: RobotStreamer answered, the total is the count');
    rs.getIntegrationForStream = realIntegrationForStream;
    rs.chatBridges = new Map();
    // home-pulse-more::clips-no-count (W3-USAGE-02 review): Media's clip series answering something that is no count
    // (negative, true, a fraction) is no answer: never "down 600%" or "up 400% on last week", and no card for a total
    // that is no count. A whole number, as a string too, is a count.
    for (const [series, want] of [
        [{ total: 5, prev_total: -1 }, { count: 5, before: null }],
        [{ total: 5, prev_total: true }, { count: 5, before: null }],
        [{ total: 5, prev_total: 2.5 }, { count: 5, before: null }],
        [{ total: true, prev_total: 0 }, null],
        [{ total: 5.5, prev_total: 1 }, null],
        [{ total: '5', prev_total: '2' }, { count: 5, before: 2 }],
    ]) {
        media.request = async () => series;
        const got = await routes._buildPulse();
        assert.deepEqual(got.clipsWeek, want, `clips-no-count: ${JSON.stringify(series)}`);
        context.render(got);
        const clipsCard = [...document.querySelectorAll('.pulse-fact-card')].find((c) => c.querySelector('.pulse-kicker').textContent === 'CLIPS MADE THIS WEEK');
        const clipsText = clipsCard ? clipsCard.textContent.replace(/\s+/g, ' ') : '';
        if (want && want.before == null) assert.match(clipsText, /clips made$/, `clips-no-count: no comparison for ${JSON.stringify(series)}: ${clipsText}`);
        if (!want) assert.equal(clipsText, '', `clips-no-count: no card for ${JSON.stringify(series)}`);
    }
    assert.match([...document.querySelectorAll('.pulse-fact-card')].map((c) => c.textContent).join('|').replace(/\s+/g, ' '), /clips made · up 150% on last week/);

    console.log('home pulse more: the day\'s streams, the last wrap, chat, new channels and follows, each a card');
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
