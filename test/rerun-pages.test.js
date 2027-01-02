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
    console.log('  ✓ the home and the channel page are wired to them');
}

loaderCheck.then(() => console.log('rerun pages: all checks passed'), (err) => { console.error(err); process.exit(1); });
