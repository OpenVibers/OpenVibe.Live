'use strict';

// Always on, the pages: the channel's offline screen plays the rerun with a plain "Rerun" chip and the recording's day
// (public/js/channel-rerun.js), and the home's "On a loop" row stands below real streams with cards that never say LIVE
// (public/js/home-loops.js). Both run here in linkedom with a fake flv.js.

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { parseHTML } = require('linkedom');

const read = (f) => fs.readFileSync(path.join(__dirname, '..', 'public', f), 'utf8');

function page(html) {
    const { window, document } = parseHTML(`<!doctype html><html><body>${html}</body></html>`);
    const ctx = { window, document, console, Date, Promise, Number, Array, String, encodeURIComponent, setTimeout, clearTimeout };
    window.window = window;
    vm.createContext(ctx);
    return { ctx, window, document };
}

// The channel's player.
{
    const { ctx, window, document } = page('<div id="ch-offline-screen"><p>old screen</p></div>');
    const players = [];
    ctx.flvjs = {
        isSupported: () => true,
        Events: { ERROR: 'error', LOADING_COMPLETE: 'complete' },
        createPlayer(source) {
            const handlers = {};
            const p = { source, handlers, destroyed: false, on: (e, fn) => { handlers[e] = fn; }, attachMediaElement() {}, load() {}, play: () => Promise.resolve(),
                pause() {}, unload() {}, detachMediaElement() {}, destroy() { p.destroyed = true; } };
            players.push(p);
            return p;
        },
    };
    vm.runInContext(read('js/channel-rerun.js'), ctx);
    const R = window.ChannelRerun;
    const host = document.getElementById('ch-offline-screen');
    const ch = { username: 'rewinder', display_name: 'Rewinder' };
    let gone = 0;
    assert.strictEqual(R.show(host, ch, null, () => gone++), false, 'no rerun in the answer: the offline screen as before');
    assert.strictEqual(R.show(host, ch, { rerun: true, recorded_at: '2026-12-20T18:00:00Z', viewers: 3 }, () => gone++), true);
    assert.strictEqual(players[0].source.url, '/api/streams/channel/rewinder/rerun.flv', 'the slot\'s small player route');
    assert.ok(host.querySelector('video.ch-rerun-video'), 'a player on the offline screen');
    assert.strictEqual(host.querySelector('.ch-rerun-chip').textContent, 'Rerun');
    const lines = [...host.querySelectorAll('.ch-rerun-line')].map((e) => e.textContent);
    assert.ok(/^Recorded .*2026/.test(lines[0]), `the recording's day (${lines[0]})`);
    assert.strictEqual(lines[1], '3 watching the rerun');
    assert.ok(!/live/i.test(host.textContent), 'a rerun never says live');
    console.log('  ✓ the channel plays the rerun with a plain Rerun chip and the recording\'s day');

    // Its feed ends at once: the channel is loaded again, and the rerun is not tried again for a while (no loop).
    players[0].handlers.complete();
    assert.strictEqual(gone, 1);
    assert.ok(players[0].destroyed, 'the player is let go');
    assert.strictEqual(host.querySelector('.ch-rerun'), null);
    assert.strictEqual(R.show(host, ch, { rerun: true }, () => gone++), false, 'a feed that just failed: the offline screen instead');
    const other = { username: 'other' };
    assert.strictEqual(R.show(host, other, { rerun: true }, () => {}), true, 'another channel plays its own');
    document.dispatchEvent(new window.CustomEvent('ov:page', { detail: { page: 'home' } }));
    assert.ok(players[1].destroyed, 'leaving the channel page stops the picture');
    console.log('  ✓ a feed that ends loads the channel again once; leaving the page stops it');
}

// The open channel page follows the rerun by itself (app-channel.js _followRerun, run as written): its status check
// starts a rerun that began after the page opened, keeps the day of the recording that plays now, drops one that is
// over, and a feed that ends draws the offline screen and asks again soon instead of loading the channel.
{
    const { ctx, window, document } = page('<div id="ch-offline-screen"></div>');
    const players = [];
    ctx.flvjs = {
        isSupported: () => true,
        Events: { ERROR: 'error', LOADING_COMPLETE: 'complete' },
        createPlayer(source) {
            const handlers = {};
            const p = { source, handlers, destroyed: false, on: (e, fn) => { handlers[e] = fn; }, attachMediaElement() {}, load() {}, play: () => Promise.resolve(),
                pause() {}, unload() {}, detachMediaElement() {}, destroy() { p.destroyed = true; } };
            players.push(p);
            return p;
        },
    };
    vm.runInContext(read('js/channel-rerun.js'), ctx);
    const R = ctx.ChannelRerun = window.ChannelRerun;
    const channel = read('js/app-channel.js');
    const start = channel.indexOf('// Always on: what the offline screen was drawn from');
    const end = channel.indexOf('// Compact "top content" cycler');
    assert.ok(start >= 0 && end > start, 'the rerun\'s follower is in app-channel.js');
    let reloads = 0;
    let faster = 0;
    Object.assign(ctx, { currentChannelUsername: 'rewinder', esc: (v) => String(v), _stopOfflineCycler() {}, loadChannelPage() { reloads++; },
        _accelerateStreamStatusPoll() { faster++; } });
    vm.runInContext(channel.slice(start, end), ctx);
    const host = document.getElementById('ch-offline-screen');
    const ch = { username: 'rewinder', offline_screen_type: 'video', offline_screen_url: '/data/offline/loop.mp4' };
    const dec20 = { rerun: true, recorded_at: '2026-12-20T18:00:00Z', viewers: 1 };
    const dec12 = { rerun: true, recorded_at: '2026-12-12T18:00:00Z', viewers: 4 };
    const lines = () => [...host.querySelectorAll('.ch-rerun-line')].map((e) => e.textContent);

    ctx._renderOfflineScreen(ch, { last_session: null });
    const offline = host.querySelector('video.ch-offline-media');
    assert.ok(offline, 'the page opened on the ordinary offline screen');
    ctx._followRerun('rewinder', { streams: [] });
    assert.strictEqual(host.querySelector('video.ch-offline-media'), offline, 'no rerun in the answer: nothing is drawn again');

    ctx._followRerun('rewinder', { streams: [], rerun: dec20 });
    assert.strictEqual(players.length, 1, 'a rerun that began after the page opened starts');
    assert.ok(R.playing('rewinder') && host.querySelector('.ch-rerun-chip'));
    assert.deepStrictEqual(lines(), [R.recordedLine(dec20.recorded_at), '1 watching the rerun']);

    ctx._followRerun('rewinder', { streams: [], rerun: dec12 });
    assert.strictEqual(players.length, 1, 'the next recording plays in the same picture');
    assert.ok(!players[0].destroyed);
    assert.deepStrictEqual(lines(), [R.recordedLine(dec12.recorded_at), '4 watching the rerun'], 'the day of the recording that plays now');
    assert.notStrictEqual(lines()[0], R.recordedLine(dec20.recorded_at));
    console.log('  ✓ an open page starts a rerun by itself and shows the day of the recording that plays now');

    ctx._followRerun('rewinder', { streams: [] });
    assert.ok(players[0].destroyed, 'a rerun that is over is dropped');
    assert.ok(!R.playing('rewinder'));
    assert.ok(host.querySelector('video.ch-offline-media') && !host.querySelector('.ch-rerun'), 'the ordinary offline screen is back');

    ctx.currentChannelUsername = 'other';
    ctx._followRerun('rewinder', { streams: [], rerun: dec20 });
    assert.strictEqual(players.length, 1, 'an answer for a channel the viewer has left changes nothing');
    ctx.currentChannelUsername = 'rewinder';

    ctx._followRerun('rewinder', { streams: [], rerun: dec20 });
    assert.strictEqual(players.length, 2);
    players[1].handlers.complete(); // its feed ends at once: the streamer went live, or it failed
    assert.strictEqual(reloads, 0, 'the channel is not loaded again');
    assert.strictEqual(faster, 1, 'the status check is asked again soon');
    assert.ok(host.querySelector('video.ch-offline-media'), 'the offline screen instead');
    ctx._followRerun('rewinder', { streams: [], rerun: dec20 });
    assert.strictEqual(players.length, 2, 'a feed that just failed is not tried again at every check');
    assert.ok(!R.mayPlay('rewinder'));
    assert.strictEqual(R.update('rewinder', dec20), false, 'nothing to update while nothing plays');
    console.log('  ✓ an over rerun is dropped in place; an ended feed draws the offline screen, no reload and no loop');
}

// The offline page's status check and the rerun, run as written (startOfflineStatusPoll, stopStreamStatusPoll and
// _followRerun from app-channel.js) with a hand-driven timer and answers that come back when the test says.
// route: the channel's name as the address says it (/@Rewinder); the channel answer says it as it is (rewinder).
function channelPoll(route = 'rewinder') {
    const { ctx, window, document } = page('<div id="ch-offline-screen"></div>');
    const players = [];
    ctx.flvjs = {
        isSupported: () => true,
        Events: { ERROR: 'error', LOADING_COMPLETE: 'complete' },
        createPlayer(source) {
            const handlers = {};
            const p = { source, handlers, destroyed: false, on: (e, fn) => { handlers[e] = fn; }, attachMediaElement() {}, load() {}, play: () => Promise.resolve(),
                pause() {}, unload() {}, detachMediaElement() {}, destroy() { p.destroyed = true; } };
            players.push(p);
            return p;
        },
    };
    vm.runInContext(read('js/channel-rerun.js'), ctx);
    const R = ctx.ChannelRerun = window.ChannelRerun;
    const channel = read('js/app-channel.js');
    const cut = (from, to) => {
        const a = channel.indexOf(from);
        const b = channel.indexOf(to, a + 1);
        assert.ok(a >= 0 && b > a, `${from} is in app-channel.js`);
        return channel.slice(a, b);
    };
    const timers = [];
    const asks = [];
    const counts = { reloads: 0, faster: 0 };
    Object.assign(ctx, {
        currentChannelUsername: route, currentPage: 'channel', esc: (v) => String(v), _stopOfflineCycler() {}, loadChannelPage() { counts.reloads++; },
        _accelerateStreamStatusPoll() { counts.faster++; }, toast() {}, _profileSubject: () => false, _channelRecordKey: (u) => u, _slotAsk: () => '',
        _streamPollTimer: null, _streamPollFast: false, _streamPollFastUntil: 0, _streamPollRearm: null, _streamPollInterval: () => 15000,
        setInterval(fn) { timers.push(fn); return timers.length; }, clearInterval() {},
        api: (url) => new Promise((resolve) => asks.push({ url, resolve })),
    });
    vm.runInContext([
        cut('const STREAM_POLL_FAST_INTERVAL', '\n/**\n * Currently-desired poll cadence'),
        cut('// Always on: what the offline screen was drawn from', '// Compact "top content" cycler'),
        cut('function startOfflineStatusPoll(', 'async function toggleChannelFollow'),
    ].join('\n'), ctx);
    const host = document.getElementById('ch-offline-screen');
    const ch = { username: 'rewinder', offline_screen_type: 'video', offline_screen_url: '/data/offline/loop.mp4' };
    // The page opens offline and its check starts; beat() is the timer's next beat (the newest poll's).
    const open = () => { ctx._renderOfflineScreen(ch, { last_session: null }); ctx.startOfflineStatusPoll(route); };
    const beat = () => timers[timers.length - 1]();
    const answer = (i, body) => { asks[i].resolve(body); return new Promise((r) => setTimeout(r, 0)); };
    const lines = () => [...host.querySelectorAll('.ch-rerun-line')].map((e) => e.textContent);
    return { ctx, window, document, R, host, players, asks, open, beat, answer, lines, counts };
}
const slot1Dec20 = { rerun: true, managed_stream_id: 100001, started_at: '2027-01-01T10:00:00Z', recorded_at: '2026-12-20T18:00:00Z', viewers: 2 };
const slot1Dec12 = { ...slot1Dec20, recorded_at: '2026-12-12T18:00:00Z', viewers: 3 };
const slot3Dec12 = { rerun: true, managed_stream_id: 100003, started_at: '2027-01-01T11:00:00Z', recorded_at: '2026-12-12T18:00:00Z', viewers: 0 };

const pollChecks = (async () => {
    // leave-during-poll: a check is out when the viewer goes Home (the route's teardown stops the poll, the page
    // event stops the picture, the channel's name stays set). Its answer says a rerun plays: nothing starts.
    const leave = (t) => {
        t.ctx.stopStreamStatusPoll();
        t.ctx.currentPage = 'home';
        t.document.dispatchEvent(new t.window.CustomEvent('ov:page', { detail: { page: 'home' } }));
    };
    {
        const t = channelPoll();
        t.open();
        t.beat();
        leave(t);
        await t.answer(0, { streams: [], rerun: slot1Dec20 });
        assert.strictEqual(t.players.length, 0, 'an answer that comes after the viewer left starts no player');
        assert.ok(!t.R.playing('rewinder'));
    }
    {
        // Home, then back on the channel before the old answer comes: the page is drawn again with its own check.
        const t = channelPoll();
        t.open();
        t.beat();
        leave(t);
        t.ctx.currentPage = 'channel';
        t.open();
        t.beat();
        await t.answer(0, { streams: [], rerun: slot1Dec20 });
        assert.strictEqual(t.players.length, 0, 'the answer of a poll that was stopped starts nothing, back on the page too');
        await t.answer(1, { streams: [], rerun: slot1Dec20 });
        assert.strictEqual(t.players.length, 1, 'the poll that runs now starts the one player');
        assert.ok(t.R.playing('rewinder'));
    }
    {
        const t = channelPoll(); // stay: the same answer on the page that asked starts one player
        t.open();
        t.beat();
        await t.answer(0, { streams: [], rerun: slot1Dec20 });
        assert.strictEqual(t.players.length, 1, 'stay: one player');
        console.log('  ✓ an answer that comes after the viewer left the channel starts no player (leave-during-poll)');
    }

    // mixed-case-start: the address says /@Rewinder (the route keeps it as typed, and the poll asks with it); the channel
    // answer says rewinder. The rerun starts, its lines follow it, it is dropped when over, its end draws the offline
    // screen and asks again, and a feed that just failed is not tried again: the same as /@rewinder.
    {
        const t = channelPoll('Rewinder');
        t.open();
        t.beat();
        await t.answer(0, { streams: [], rerun: slot1Dec20 });
        assert.strictEqual(t.players.length, 1, '/@Rewinder: the rerun starts, one player');
        assert.ok(t.R.playing('rewinder') && t.R.playing('Rewinder'));
        assert.strictEqual(t.players[0].source.url, '/api/streams/channel/rewinder/rerun.flv', 'the feed of the channel under its own name');
        assert.deepStrictEqual(t.lines(), [t.R.recordedLine(slot1Dec20.recorded_at), '2 watching the rerun']);
        t.beat();
        await t.answer(1, { streams: [], rerun: slot1Dec12 });
        assert.strictEqual(t.players.length, 1, 'the same rerun: the same picture');
        assert.deepStrictEqual(t.lines(), [t.R.recordedLine(slot1Dec12.recorded_at), '3 watching the rerun'], 'its lines in place');
        t.beat();
        await t.answer(2, { streams: [] });
        assert.ok(t.players[0].destroyed && !t.R.playing('rewinder'), 'over: zero players');
        assert.ok(t.host.querySelector('video.ch-offline-media') && !t.host.querySelector('.ch-rerun'), 'the ordinary offline screen');
        t.beat();
        await t.answer(3, { streams: [], rerun: slot1Dec20 });
        assert.strictEqual(t.players.length, 2, 'a rerun again: a player again');
        t.players[1].handlers.complete(); // its feed ends at once
        assert.strictEqual(t.counts.reloads, 0, 'no reload');
        assert.strictEqual(t.counts.faster, 1, 'its end asks the status again soon');
        assert.ok(t.host.querySelector('video.ch-offline-media') && !t.host.querySelector('.ch-rerun'), 'its end draws the offline screen');
        t.beat();
        await t.answer(4, { streams: [], rerun: slot1Dec20 });
        assert.strictEqual(t.players.length, 2, 'a feed that just failed is not tried again (its minute, whatever the spelling)');
        assert.ok(!t.R.mayPlay('Rewinder') && !t.R.mayPlay('rewinder'));
        console.log('  ✓ /@Rewinder follows the rerun as /@rewinder does (mixed-case-start)');
    }

    // new-slot: slot 100001 plays Dec 20 with 2 viewers; a newer rerun on slot 100003 starts (Dec 12, nobody yet). Its
    // lines never go under the old feed: the picture starts again from the channel's feed, which is the newer one.
    {
        const t = channelPoll();
        t.open();
        t.beat();
        await t.answer(0, { streams: [], rerun: slot1Dec20 });
        assert.deepStrictEqual(t.lines(), [t.R.recordedLine(slot1Dec20.recorded_at), '2 watching the rerun']);
        t.beat();
        await t.answer(1, { streams: [], rerun: slot3Dec12 });
        assert.strictEqual(t.players.length, 2, 'another slot\'s rerun: a new feed');
        assert.ok(t.players[0].destroyed, 'the old feed is let go');
        assert.deepStrictEqual(t.lines(), [t.R.recordedLine(slot3Dec12.recorded_at)], 'the lines are the new feed\'s');
        t.beat();
        await t.answer(2, { streams: [], rerun: { ...slot3Dec12, started_at: '2027-01-01T12:00:00Z' } });
        assert.strictEqual(t.players.length, 3, 'a newer session on the same slot: a new feed too');
        t.beat();
        await t.answer(3, { streams: [], rerun: { ...slot3Dec12, started_at: '2027-01-01T12:00:00Z', recorded_at: slot1Dec20.recorded_at, viewers: 1 } });
        assert.strictEqual(t.players.length, 3, 'the same session: updated in place');
        assert.ok(!t.players[2].destroyed);
        assert.deepStrictEqual(t.lines(), [t.R.recordedLine(slot1Dec20.recorded_at), '1 watching the rerun']);
        console.log('  ✓ a rerun on another slot, or a newer one, starts its own feed; the same one updates in place (new-slot)');
    }

    // reverse-polls: two checks are out on the same rerun; the newer (Dec 12) comes back first, the older (Dec 20) last.
    {
        const t = channelPoll();
        t.open();
        t.beat();
        await t.answer(0, { streams: [], rerun: slot1Dec20 });
        t.beat();
        t.beat();
        await t.answer(2, { streams: [], rerun: slot1Dec12 });
        await t.answer(1, { streams: [], rerun: slot1Dec20 });
        assert.strictEqual(t.players.length, 1);
        assert.deepStrictEqual(t.lines(), [t.R.recordedLine(slot1Dec12.recorded_at), '3 watching the rerun'], 'a late older answer is dropped');
        t.beat();
        await t.answer(3, { streams: [] });
        assert.ok(!t.R.playing('rewinder'), 'a newer answer still counts');
    }
    {
        const t = channelPoll(); // ordered: Dec 20, then Dec 12
        t.open();
        t.beat();
        await t.answer(0, { streams: [], rerun: slot1Dec20 });
        t.beat();
        t.beat();
        await t.answer(1, { streams: [], rerun: slot1Dec20 });
        await t.answer(2, { streams: [], rerun: slot1Dec12 });
        assert.deepStrictEqual(t.lines(), [t.R.recordedLine(slot1Dec12.recorded_at), '3 watching the rerun'], 'ordered: Dec 12');
        console.log('  ✓ a status answer that comes back after a newer one changes nothing (reverse-polls)');
    }
})();

// The home's row.
{
    const { ctx, window, document } = page('<div class="container"><div id="stream-grid-live"></div><div class="home-agents" id="home-agents" hidden></div><div id="after"></div></div>');
    vm.runInContext(read('js/home-loops.js'), ctx);
    window.homeLoops([{ rerun: true, username: 'rewinder', display_name: 'Rewinder', recorded_at: '2026-12-20T18:00:00Z', viewers: 2, title: 'Main',
        thumbnail_url: 'https://media.example/t/1.webp' }, { username: 'sneaky', display_name: 'Not a rerun' }]);
    const row = document.getElementById('home-loops');
    assert.ok(row && !row.hidden, 'the row shows');
    assert.strictEqual(row.previousElementSibling.id, 'home-agents', 'below real streams and the Agents row');
    assert.ok(/On a loop/.test(row.querySelector('h2').textContent));
    const cards = row.querySelectorAll('.home-loop-card');
    assert.strictEqual(cards.length, 1, 'only what says rerun: true');
    assert.strictEqual(cards[0].getAttribute('href'), '/@rewinder');
    assert.strictEqual(cards[0].querySelector('.home-loop-chip').textContent, 'Rerun');
    assert.ok(/Recorded .*2026 · 2 watching · Main/.test(cards[0].querySelector('.agent-card-meta').textContent));
    assert.ok(!/\blive\b/i.test(cards[0].textContent), 'a loop card never says LIVE');
    window.homeLoops([]);
    assert.ok(row.hidden, 'nobody on a loop: the row hides');
    console.log('  ✓ the home\'s On a loop row stands below real streams and never says LIVE');
}

// The home's loader: the newest answer wins, an empty one too, even while home-loops.js is still on its way
// (app-home.js _homeLoops, run as written with a stand-in loader).
const loaderCheck = (async () => {
    const home = read('js/app-home.js');
    const start = home.indexOf('// Always on: channels on a loop');
    const end = home.indexOf('/** The Agents live row');
    assert.ok(start >= 0 && end > start, 'the loader is in app-home.js');
    const { ctx, window, document } = page('<div class="container"><div class="home-agents" id="home-agents" hidden></div></div>');
    // linkedom's windows share their globals: the row's block above left homeLoops defined, and this page has not loaded it.
    delete window.homeLoops;
    assert.strictEqual(typeof window.homeLoops, 'undefined');
    let done = null;
    let pending = null;
    let loads = 0;
    window.ov = ctx.ov = { load(name) {
        assert.strictEqual(name, 'homeLoops');
        loads++;
        pending = new Promise((resolve) => { done = () => { vm.runInContext(read('js/home-loops.js'), ctx); ctx.homeLoops = window.homeLoops; resolve(); }; });
        return pending;
    } };
    vm.runInContext(`${home.slice(start, end)}\nwindow._homeLoops = _homeLoops;`, ctx);
    const rewinder = { rerun: true, username: 'rewinder', display_name: 'Rewinder', viewers: 1 };
    // Last visit's kept answer has the rerun; the fresh one, in before the script, says the channel is live now.
    window._homeLoops([rewinder]);
    window._homeLoops([]);
    done();
    await pending; // the loader's own .then ran first: it was attached before this await
    {
        assert.strictEqual(loads, 1);
        const row = document.getElementById('home-loops');
        assert.ok(!row || row.hidden, 'a fresh [] before the script arrives: no loop shown for a live channel');
        assert.strictEqual(document.querySelectorAll('.home-loop-card').length, 0);
        // Once loaded, [] hides and a fresh rerun shows one card.
        window._homeLoops([rewinder]);
        assert.strictEqual(document.querySelectorAll('.home-loop-card').length, 1, 'a fresh rerun: one card');
        window._homeLoops([]);
        assert.ok(document.getElementById('home-loops').hidden, 'already loaded, then []: hidden');
        console.log('  ✓ a kept loop cleared before the script loads stays hidden (cached-loop-cleared-before-load)');
    }
})();

// Wired in: the home draws the row from the stream list on both of its reads, and the channel asks for the player.
{
    const home = read('js/app-home.js');
    assert.ok(/_homeLoops\(liveData\.on_a_loop\)/.test(home) && /_homeLoops\(d\.on_a_loop\)/.test(home), 'the first paint and the refresh');
    assert.ok(/ov\.load\('homeLoops'\)/.test(home), 'loaded only once somebody is on a loop');
    const features = JSON.parse(read('features.json'));
    const f = features.features || features;
    assert.deepStrictEqual(f.homeLoops.js, ['/js/home-loops.js']);
    assert.ok(f.channel.js.includes('/js/channel-rerun.js'));
    assert.ok(/ChannelRerun\.show\(host, ch, data\.rerun/.test(read('js/app-channel.js')));
    assert.ok(/_followRerun\(username, data\)/.test(read('js/app-channel.js')), 'the offline status check follows the rerun');
    console.log('  ✓ the home and the channel page are wired to them');
}

Promise.all([loaderCheck, pollChecks]).then(() => console.log('rerun pages: all checks passed'), (err) => { console.error(err); process.exit(1); });
