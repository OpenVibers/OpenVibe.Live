'use strict';
// Real browser entry points with deterministic media, polling, clock, and window-close boundaries.
// The Chrome companion covers layout; these cases also run where Chrome isn't installed.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const asset = (file) => fs.readFileSync(path.join(__dirname, '..', 'public', 'js', file), 'utf8');
const pipCode = asset('stream-pip.js'), embedCode = asset('channel-embed.js');
const defer = () => { let resolve; const promise = new Promise((done) => { resolve = done; }); return { promise, resolve }; };
const reply = (data) => ({ ok: true, json: async () => data });
const flush = () => new Promise(setImmediate);

function dom() {
    const document = {};
    class Element {
        constructor(parent) {
            this.parent = parent;
            this.children = new Map();
            this.data = new Map();
            this.dataset = {}; this.style = {}; this.handlers = {}; this.muted = true;
            const classes = new Set();
            this.classList = {
                add: (c) => classes.add(c), remove: (c) => classes.delete(c), contains: (c) => classes.has(c),
                toggle: (c, on) => on ? classes.add(c) : classes.delete(c),
            };
        }
        addEventListener(k, fn) { this.handlers[k] = fn; }
        removeEventListener(k) { delete this.handlers[k]; }
        fire(k, extras = {}) { return this.handlers[k]?.({ target: this, preventDefault() {}, ...extras }); }
        contains(el) { return el === this || !!el?.parent && this.contains(el.parent); }
        focus() { document.activeElement = this; }
        setAttribute(k, v) { this.data.set(k, v); }
        getAttribute(k) { return this.data.get(k); }
        querySelector(sel) {
            if (!this.children.has(sel)) this.children.set(sel, new Element(this));
            return this.children.get(sel);
        }
        querySelectorAll() { return [this.main]; }
        appendChild(el) { el.parent = this; this.overlay = el; }
        remove() { if (this.parent?.overlay === this) this.parent.overlay = null; this.parent = null; }
        closest() { return null; }
        play() { return Promise.resolve(); }
    }
    document.body = new Element();
    document.body.focus();
    document.documentElement = new Element();
    document.documentElement.setAttribute('data-ov-motion', 'off');
    document.createElement = () => new Element();
    document.addEventListener = (...args) => document.body.addEventListener(...args);
    document.removeEventListener = (...args) => document.body.removeEventListener(...args);
    document.fire = (...args) => document.body.fire(...args);
    return { document, make: (parent) => new Element(parent) };
}

async function host(more = {}) {
    const { document, make } = dom();
    const video = make(document.body), chat = make(document.body);
    video.main = make(video); video.main.muted = false;
    document.hidden = false;
    document.getElementById = () => video;
    const timeouts = new Map(), intervals = new Map(), requests = [], players = [], windows = [];
    let timer = 0, shouldBlock = false;
    const add = (map) => (fn, ms) => { const id = ++timer; map.set(id, { fn, ms }); return id; };
    const find = (map, ms) => [...map.entries()].find(([, job]) => job.ms === ms);
    const run = (map, ms) => {
        const found = find(map, ms);
        if (!found) return false;
        const [id, job] = found;
        if (map === timeouts) map.delete(id);
        return job.fn() ?? true;
    };
    const context = {
        document, performance: { now: () => 100 }, URLSearchParams,
        console: { warn() {} },
        setTimeout: add(timeouts), setInterval: add(intervals),
        clearTimeout: (id) => timeouts.delete(id), clearInterval: (id) => intervals.delete(id),
        // A real event target, as in a browser: the page's live feed reaches the PiPs as window events (#1628).
        window: Object.assign(new EventTarget(), { open(url) {
            if (shouldBlock) return null;
            const item = { url, closed: false, focused: 0, close() { this.closed = true; }, focus() { this.focused++; } };
            windows.push(item); return item;
        } }),
        fetch(url, opts) { const req = defer(); Object.assign(req, { url, opts }); requests.push(req); return req.promise; },
        flvjs: { isSupported: () => true, Events: { ERROR: 'error' }, createPlayer(cfg) {
            const item = { id: Number(/\/([0-9]+)\.flv/.exec(cfg.url)[1]), destroyed: false, attachMediaElement() {},
                load() {}, on(_event, fn) { this.error = fn; }, destroy() { this.destroyed = true; } };
            players.push(item); return item;
        } },
    };
    vm.runInNewContext(pipCode, context, { filename: 'stream-pip.js' });
    const api = context.window.streamPip;
    const source = (id, more = {}) => ({ live: id !== null, stream_id: id, source_msid: 222, slug: 'main-camera',
        username: 'camera-fixture', protocol: 'rtmp', muted: true, ...more });
    await api.attach({ id: 555, managed_stream_id: 777, pip_overlays: [source(900)], ...more });
    const box = () => video.overlay;
    const button = () => box().querySelector('[data-act="popout"]');
    const open = () => { button().focus(); api.act(222, 'popout'); return windows.at(-1); };
    const answer = async (request, pips) => { request.resolve(reply({ pips })); await flush(); };
    const poll = async (pips) => { run(intervals, 30000); await answer(requests.at(-1), pips); };
    const push = (name, detail) => context.window.dispatchEvent(new CustomEvent(`openvibe:${name}`, { detail }));
    return { api, box, button, chat, document, open, poll, players, video, requests, source, push,
        time: (ms) => run(timeouts, ms), next: (ms) => run(intervals, ms), has: (ms) => !!find(timeouts, ms),
        setBlocked: (blocked) => { shouldBlock = blocked; }, lastWindow: () => windows.at(-1), answer };
}

async function embed(search, initial, topLevel = true) {
    const { document, make } = dom();
    const elements = new Map();
    document.getElementById = (id) => {
        if (!elements.has(id)) elements.set(id, make(document.body));
        return elements.get(id);
    };
    const started = [], destroyed = [], pending = [], times = [];
    const window = {};
    const parent = topLevel ? window : { postMessage() {} };
    let reload;
    const video = document.getElementById('video-element');
    video.paused = false;
    const context = {
        window, parent, document, location: { pathname: '/embed/camera-fixture', search },
        initPlayer(stream) {
            started.push({ id: stream.id, muted: video.muted });
            return true;
        },
        destroyPlayer: () => destroyed.push(true),
        setInterval(fn) { reload = fn; }, setTimeout(fn) { times.push(fn); },
        addEventListener() {},
        fetch() { let d = defer(); pending.push(d); return d.promise; },
    };
    vm.runInNewContext(embedCode, context, { filename: 'channel-embed.js' });
    const feed = (d, streams) => d.resolve(reply({ streams, channel: { username: 'camera-fixture' } }));
    feed(pending[0], initial);
    await flush();
    const complete = async (d, streams) => { feed(d, streams); await flush(); };
    const poll = async (streams) => { reload(); await complete(pending.at(-1), streams); };
    return { video, window, started, destroyed, poll, pending, reload, complete, elements };
}

const broadcast = (id, slot, slug = 'main-camera') => ({ id, is_live: true, managed_stream_id: slot, managed_stream_slug: slug });
const wanted = broadcast(900, 222), other = broadcast(901, 223, 'other-camera'), newer = broadcast(902, 222, 'new-slug');
const cases = [
    ['selected stable slot: present / down / renamed / overlapping sessions / no accidental fallback', async () => {
        const e = await embed('?stream=900&source=222&slot=main-camera', [other, wanted]);
        assert.deepEqual(e.started.map((s) => s.id), [900]);
        await e.poll([other, broadcast(903, 224)]); // same slug on a different slot still cannot replace the target
        assert.equal(e.elements.get('offline').style.display, 'block');
        await e.poll([other, newer, wanted]);         // channel route orders newest first; old session may briefly coexist
        assert.deepEqual(e.started.map((s) => s.id), [900, 902]);
        assert.equal(e.destroyed.length, 1);
    }],
    ['slow older embed response never rewinds a selected replacement; legacy stream and bare embed still work', async () => {
        const e = await embed('?stream=900&source=222', [wanted]);
        e.reload(); e.reload();
        await e.complete(e.pending[2], [newer, other]);
        await e.complete(e.pending[1], [wanted, other]);
        assert.deepEqual(e.started.map((s) => s.id), [900, 902]);
        const exact = await embed('?stream=900', [other, wanted]);
        await exact.poll([other, newer]);
        assert.deepEqual(exact.started.map((s) => s.id), [900]);
        assert.deepEqual((await embed('', [other, wanted])).started.map((s) => s.id), [901]);
    }],
    ['queued and parked retries are consumed; newest poll wins; Listen and existing Chat focus survive', async () => {
        const h = await host();
        h.players[0].error(); h.document.hidden = true;
        assert.ok(h.time(2000)); // queued callback parks
        h.document.hidden = false;
        h.players[0].error(); // queues again before visibility callback: both retry sources are now present
        assert.ok(h.has(4000));
        h.api.act(222, 'listen');
        const win = h.open();
        assert.equal(h.has(4000), false, 'popup cancels queued reconnect');
        assert.equal(h.players[0].destroyed, true);
        h.next(30000); h.next(30000);
        await h.answer(h.requests[1], [h.source(902)]);
        await h.answer(h.requests[0], [h.source(901)]);
        assert.deepEqual(h.players.map((p) => p.id), [900]);
        h.chat.focus();
        win.closed = true;
        h.document.fire('visibilitychange'); h.next(500); h.document.fire('visibilitychange'); h.next(1000);
        assert.deepEqual(h.players.map((p) => p.id), [900, 902]);
        assert.strictEqual(h.document.activeElement, h.chat);
        assert.strictEqual(h.box().querySelector('.ov-pip-video').muted, false);
        assert.strictEqual(h.video.main.muted, true);
        assert.match(win.url, /^\/embed\/camera-fixture\?stream=900&source=222&slot=main-camera&sound=1$/);
        h.api.detach();
        assert.equal(h.video.main.muted, false);
    }],
    ['a parked retry cannot reconnect after restore, including without a visibility event before close', async () => {
        const h = await host();
        h.players[0].error(); h.document.hidden = true;
        h.time(2000); h.document.hidden = false;
        const win = h.open(); win.closed = true; h.next(500);
        h.document.fire('visibilitychange'); h.next(1000);
        assert.deepEqual(h.players.map((p) => p.id), [900, 900]);
    }],
    ['fallback popout does not take focus from chat after a button or keyboard launch', async () => {
        for (const launch of ['button', 'keyboard']) {
            const h = await host();
            let win;
            if (launch === 'button') win = h.open();
            else {
                h.box().focus();
                h.box().fire('keydown', { key: 'P' });
                // A second request while open focuses the same window.
                h.api.act(222, 'popout');
                win = h.lastWindow();
                assert.equal(win.focused, 1);
            }
            h.chat.focus();
            win.closed = true; h.next(500);
            assert.strictEqual(h.document.activeElement, h.chat);
        }
    }],
    ['configured offline window stays open; on recovery restores one; actual removal and offline close restore none', async () => {
        const h = await host();
        const win = h.open();
        await h.poll([h.source(null)]);
        assert.equal(win.closed, false);
        await h.poll([h.source(902)]);
        h.document.body.focus(); win.closed = true; h.next(500);
        assert.deepEqual(h.players.map((p) => p.id), [900, 902]);
        assert.strictEqual(h.document.activeElement, h.box(), 'the launch owner gets focus back when nothing took it');
        const removed = h.open();
        await h.poll([]);
        assert.equal(removed.closed, true);
        h.next(500);
        assert.deepEqual(h.players.map((p) => p.id), [900, 902]);
        assert.equal(h.box(), null);
        const o = await host(), offline = o.open();
        await o.poll([o.source(null)]);
        offline.closed = true; o.next(500); o.document.fire('visibilitychange');
        assert.deepEqual(o.players.map((p) => p.id), [900]);
        assert.equal(o.box(), null);
    }],
    ['live-feed pushes while popped out re-read the list at once, but never start a session behind the window (#1628 x #1630)', async () => {
        const h = await host();
        assert.ok(h.time(250), 'attach queues its catch-up read');
        await h.answer(h.requests.at(-1), [h.source(900)]);
        const win = h.open();
        assert.equal(h.players[0].destroyed, true, 'the popped box hands its session to the window');
        const reads = h.requests.length;
        h.push('stream-ended', { managed_id: 222 });
        assert.ok(h.time(250), 'a push for the source re-reads the list at once');
        assert.equal(h.requests.length, reads + 1);
        await h.answer(h.requests.at(-1), [h.source(null)]);
        assert.equal(win.closed, false, 'the configured source going offline leaves its window open');
        assert.ok(h.box(), 'and keeps the popped box');
        h.push('stream-live', { managed_id: 222 });
        assert.ok(h.time(250));
        await h.answer(h.requests.at(-1), [h.source(903)]);
        h.push('pips-changed', { managed_id: 777 });
        assert.ok(h.time(250), 'a Go Live edit of the host slot re-reads the list at once');
        await h.answer(h.requests.at(-1), [h.source(903)]);
        assert.deepEqual(h.players.map((p) => p.id), [900], 'no in-page session behind the open window');
        win.closed = true; h.next(500);
        assert.deepEqual(h.players.map((p) => p.id), [900, 903], 'closing the window resumes exactly one session, on the new stream');
        h.push('pips-changed', { managed_id: 4242 });
        assert.equal(h.has(250), false, 'a push for an unrelated slot does not re-read');
        h.api.detach();
        h.push('pips-changed', { managed_id: 777 });
        assert.equal(h.has(250), false, 'a detached page stops listening');
    }],
    ['a push re-read revalidates past the 15 s cache, the 30 s poll does not, and every read names an unlisted slot (#1628 x #1888)', async () => {
        const h = await host({ managed_stream_slug: 'hidden-k3x9' });
        assert.ok(h.time(250), 'attach queues its catch-up read');
        const first = h.requests.at(-1);
        assert.equal(first.url, '/api/streams/555/pips?slot=hidden-k3x9', 'the read names the slot, as main\'s gate needs');
        assert.equal(first.opts.cache, 'no-cache', 'the catch-up read revalidates');
        await h.answer(first, [h.source(900)]);
        h.push('pips-changed', { managed_id: 777 });
        assert.ok(h.time(250), 'a Go Live edit re-reads at once');
        const pushed = h.requests.at(-1);
        assert.equal(pushed.opts.cache, 'no-cache', 'and that read does not take the copy cached before the edit');
        assert.equal(pushed.url, '/api/streams/555/pips?slot=hidden-k3x9');
        await h.answer(pushed, [h.source(900)]);
        h.next(30000);
        const timed = h.requests.at(-1);
        assert.notEqual(timed, pushed, 'the 30 s poll reads');
        assert.equal(timed.opts.cache, undefined, 'the plain poll keeps the shared cache main serves (public max-age=15)');
        const listed = await host();
        assert.ok(listed.time(250));
        assert.equal(listed.requests.at(-1).url, '/api/streams/555/pips', 'a listed slot reads by number, as before');
    }],
    ['a blocked note survives live/error/retry updates and reveals the current state at expiry', async () => {
        const h = await host(), box = h.box();
        const video = box.querySelector('.ov-pip-video');
        const label = box.querySelector('.ov-pip-state').querySelector('.ov-pip-state-t');
        h.setBlocked(true);
        assert.equal(h.open(), undefined);
        video.fire('timeupdate'); h.players[0].error(); h.time(2000); await flush(); video.fire('timeupdate');
        assert.match(label.textContent, /Pop-up blocked/);
        assert.equal(box.dataset.state, 'waiting', 'blocked overlay stays visible even as frames play');
        assert.equal(box.classList.contains('is-popped'), false);
        assert.ok(h.time(3500));
        assert.equal(box.dataset.state, 'live', 'do not restore a stale snapshot from before the note');
        assert.equal(label.textContent, '');
    }],
    ['popup Listen preference is explicit, ordinary framed embeds initially stay muted', async () => {
        const direct = await embed('?source=222&sound=1', [wanted]);
        const framed = await embed('?source=222&sound=1', [wanted], false);
        assert.equal(direct.started[0].muted, false);
        assert.equal(direct.window.OVChannelEmbedMuted, false);
        assert.equal(framed.started[0].muted, true);
        assert.equal(framed.window.OVChannelEmbedMuted, true);
    }],
];

(async () => {
    for (const [label, verify] of cases) {
        try { await verify(); console.log('ok - ' + label); }
        catch (e) { process.exitCode = 1; console.error('not ok - ' + label, '\n', e); }
    }
})();
