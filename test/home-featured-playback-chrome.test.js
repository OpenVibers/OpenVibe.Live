'use strict';

// Mount the featured module with Shared's actual label decisions and theme tokens. Control
// the poll, media events and deadlines independently so an obsolete frame can arrive last.
const assert = require('node:assert/strict');
const path = require('node:path');
const express = require('express');
const h = require('openvibe-shared/browser-harness');
const { BUILTIN_THEMES } = require('openvibe-shared/builtin-themes');
const { gotoReady, localChromeArgs } = require('./helpers/chrome-ready');

if (process.env.OV_SKIP_BROWSER === '1' || !h.findChrome()) {
    console.log('home-featured-playback-chrome: skipped (no Chrome)');
    process.exit(0);
}

function fixture() {
    const callbacks = new Map();
    let seq = 0;
    function timer(fn, ms) {
        callbacks.set(++seq, { fn, ms });
        return seq;
    }
    window.setTimeout = window.setInterval = timer;
    window.clearTimeout = window.clearInterval = id => callbacks.delete(id);
    window.fire = ms => {
        for (const [id, t] of [...callbacks]) {
            if (t.ms !== ms) continue;
            if (ms !== 30000) callbacks.delete(id);
            t.fn();
        }
    };
    window.IntersectionObserver = class {
        constructor(fn) { window.intersect = visible => fn([{ isIntersecting: visible, intersectionRatio: Number(visible) }]); }
        observe() {}
        disconnect() {}
    };
    window.OpenVibeNavbar = { session: { token: 'fixture', user: { subject: 'viewer' } } };
    sessionStorage.setItem('ov_label_prefs', JSON.stringify({
        at: Date.now(), subject: 'viewer', prefs: { language: 'show', spoilers: 'blur', graphic: 'hide' },
    }));
    // window.previousRelease: a tab still on the last release's app.js (no data-ov-labels-all) loads this file after a deploy.
    window.ovLabelsAttr = s => s.label ? ' data-ov-labels="' + s.label + '"' + (window.previousRelease ? '' : ' data-ov-labels-all="' + s.label + '"') : '';
    window.api = async url => {
        if (url.includes('/chat')) return { available: true, messages: [] };
        if (url.includes('?not=') && window.nextRequest) return window.nextRequest;
        return { stream: { ...window.stream }, count: 2 };
    };
    window.Hls = class extends EventTarget {
        static Events = { MANIFEST_PARSED: 'parsed', ERROR: 'error' };
        static isSupported() { return !window.nativeHls; }
        on(type, fn) { this.addEventListener(type, e => fn(type, e.detail)); }
        once(type, fn) { this.addEventListener(type, fn, { once: true }); }
        off() {}
        loadSource(url) { this.url = url; }
        attachMedia(video) { video.engine = this; this.dispatchEvent(new Event('parsed')); }
        destroy() { this.destroyed = true; }
    };
    // flv.js as the OBS (RTMP) relay player: errors arrive through its own emitter, frames through the video.
    window.flvjs = {
        isSupported: () => true,
        createPlayer(source) {
            const p = new EventTarget();
            return Object.assign(p, {
                source,
                on(type, fn) { p.addEventListener(type, e => fn(...(e.detail || []))); },
                attachMediaElement(video) { video.engine = p; },
                load() {}, pause() {}, unload() {}, detachMediaElement() {},
                destroy() { p.destroyed = true; },
            });
        },
    };
    // The relay: `relay.decode()` is a decoded video frame, `relay.source.socket.readyState = 3` a closed socket.
    window.JSMpeg = { Player: class {
        constructor(url, opts) {
            Object.assign(this, { url, opts, source: { socket: { readyState: 1 } } });
            window.output = this.audioOut = opts.audio && { volume: 1 };
            window.relay = this;
        }
        decode() { this.opts.onVideoDecode?.({}, 0); }
        play() {}
        pause() {}
        destroy() { this.destroyed = true; }
    } };
    const proto = HTMLMediaElement.prototype;
    proto.play = async function () {};
    proto.pause = proto.load = function () {};
    proto.canPlayType = () => 'probably';
    // Keep native HLS on loopback too. Drive its real DOM events explicitly.
    Object.defineProperty(proto, 'src', { set(url) { this.fixtureUrl = url; }, get() { return this.fixtureUrl; } });
}

const app = express();
app.get('/featured.js', (_req, res) => res.sendFile(path.resolve(__dirname, '../public/js/home-featured.js')));
// flv.js's script request never answers: a stalled load is the start deadline's to end. Each request that reaches the
// server is logged, so the page can tell a fresh request from a retry that rejoined the hung one.
const flvAsked = [];
const flvWaiters = new Set();
app.get('/js/vendor/flv-1.6.2.min.js', (req) => {
    flvAsked.push(req.originalUrl);
    for (const wake of flvWaiters) wake();
});
// The requests so far (then forgotten), answered once `min` have arrived or after 3 s with what there is.
app.get('/flv-asked', (req, res) => {
    const min = Number(req.query.min) || 0;
    const answer = () => {
        flvWaiters.delete(check);
        clearTimeout(timer);
        res.json(flvAsked.splice(0));
    };
    const check = () => { if (flvAsked.length >= min) answer(); };
    const timer = setTimeout(answer, 3000);
    flvWaiters.add(check);
    check();
});
// JSMpeg's script request never answers either (a case deletes the page's fake JSMpeg to reach it).
app.get('/js/jsmpeg.min.js', () => {});
app.get('/featured.css', (_req, res) => res.sendFile(path.resolve(__dirname, '../public/css/features/featured.css')));
for (const file of ['ov-labels.js', 'ov-labels.css']) {
    app.get('/' + file, (_req, res) => res.sendFile(path.join(path.dirname(require.resolve('openvibe-shared')), file)));
}
app.get('/', (req, res) => {
    const theme = BUILTIN_THEMES.find(t => t.id === req.query.theme);
    const vars = Object.entries(theme.variables).map(([key, value]) => key + ':' + value).join(';');
    res.send(`<!doctype html><html data-theme-mode="${theme.mode}" data-ov-motion="off"><meta name="viewport" content="width=device-width">
        <style>:root{${vars}}</style><link rel="stylesheet" href="/featured.css">
        <button id="home-featured-toggle" hidden>Show featured</button><section id="home-featured" hidden></section>
        <script>(${fixture})();</script><script src="/ov-labels.js"></script><script src="/featured.js"></script></html>`);
});

async function exercise() {
    const failures = [];
    const one = sel => document.querySelector(sel);
    const video = () => one('.hf-media video');
    const sound = () => {
        const b = one('.hf-sound');
        return b && b.getClientRects().length ? b.getAttribute('aria-label') : null;
    };
    const check = (condition, message) => { if (!condition) throw new Error(message); };
    const settle = () => scheduler.yield(); // pending promises and label observers run before the next task
    const playlist = 'https://preview.invalid/live.m3u8';
    const mount = async (preview = playlist, label = '', native = false, protocol = 'webrtc', endpoint = { videoPort: 9710, flvUrl: '/api/streams/rtmp-proxy/1.flv' }) => {
        if (sound() === 'Mute') one('.hf-sound').click();
        homeFeatured.stop();
        localStorage.removeItem('ov_home_featured_off');
        window.nextRequest = null;
        window.nativeHls = native;
        Object.defineProperty(document, 'hidden', { configurable: true, value: false });
        window.stream = { id: 1, username: 'fixture', title: 'Live', protocol, endpoint, preview_url: preview, label };
        homeFeatured.boot(true);
        await settle();
        OVLabels.apply();
        await settle();
        // Nothing plays by itself (2027-01-01): the thumbnail stands there until somebody asks for the live picture.
        check(!video() && !one('.hf-media canvas'), 'the card opened as a picture');
        await ask();
    };
    const ask = async () => { const b = one('.hf-peek'); if (b && !b.hidden && b.getAttribute('aria-pressed') !== 'true') { b.click(); await settle(); } };
    const refresh = async url => { stream.preview_url = url; fire(30000); await settle(); };
    const frame = async v => {
        check(v, 'expected a video waiting for a frame');
        Object.defineProperties(v, {
            readyState: { configurable: true, value: 2 }, videoWidth: { configurable: true, value: 320 },
            videoHeight: { configurable: true, value: 180 },
        });
        v.dispatchEvent(new Event('loadeddata'));
        await settle();
    };
    const still = () => check(one('.hf-frame') && !video() && !sound(), 'expected still frames with no sound control');
    const playable = async () => {
        await frame(video());
        check(sound() === 'Unmute' && video().muted, 'a playable preview must offer Unmute and start muted');
        one('.hf-sound').click();
        check(sound() === 'Mute' && !video().muted && one('.hf-sound').getAttribute('aria-pressed') === 'true', 'Unmute must affect the mounted player');
    };
    async function run(name, fn) {
        try { await fn(); } catch (err) { failures.push(name + ': ' + err.message); }
    }

    for (const [label, state] of [['', null], ['language', 'show'], ['spoilers', 'blur'], ['graphic', 'hide']]) {
        await run('label ' + (state || 'unlabeled'), async () => {
            await mount(playlist, label);
            check(one('.hf').getAttribute('data-ov-labels-state') === state, 'Shared applied its preference');
            if (state === 'hide') {
                check(!one('.hf').getClientRects().length, 'Shared hides the card');
                still();
                return;
            }
            if (state === 'blur') {
                still();
                one('.ov-labels-gate').click();
                await settle();
                still();   // opened, it is a picture like any other
                await ask();
            }
            await playable();
        });
    }
    // 12-22 (plan 68): the JSMPEG relay waits for its first decoded frame, and a closed or silent socket falls back to stills.
    const canvas = () => one('.hf-media canvas');
    const relayStill = () => check(one('.hf-frame') && !canvas() && !sound(), 'expected still frames with no relay canvas or sound control');
    const relayPending = () => check(canvas() && getComputedStyle(canvas()).visibility === 'hidden' && !sound(), 'expected a hidden relay canvas with no sound control');
    const relayPlays = async () => {
        relay.decode();
        await settle();
        check(canvas() && getComputedStyle(canvas()).visibility === 'visible' && !one('.hf-frame'), 'the first frame shows the canvas and drops the still');
        check(sound() === 'Unmute' && window.output?.volume === 0, 'relay starts muted');
        one('.hf-sound').click();
        check(sound() === 'Mute' && window.output.volume === 1, 'relay Unmute enables audio');
    };
    const ticks = async (n, each = () => {}) => {
        for (let i = 0; i < n; i++) { each(); fire(2000); await settle(); }
    };
    await run('relay sound', async () => {
        await mount(null, '', false, 'jsmpeg');
        relayPending();
        check(relay.opts.reconnectInterval === 0, 'JSMpeg does not reopen the socket behind our back');
        await relayPlays();
    });
    for (const cause of ['no picture', 'closed socket']) {
        await run('relay ' + cause + ' before a frame falls back and retries', async () => {
            await mount(null, '', false, 'jsmpeg');
            const first = relay;
            if (cause === 'closed socket') {
                first.source.socket.readyState = 3;
                await ticks(1);
            } else {
                await ticks(4);
                relayPending();
                await ticks(1);
            }
            check(first.destroyed, 'the failed relay is released');
            relayStill();
            fire(4000);
            await settle();
            check(relay !== first && one('.hf-frame'), 'the relay is tried again over the still');
            relayPending();
            await relayPlays();
        });
        await run('relay ' + cause + ' while playing falls back and retries', async () => {
            await mount(null, '', false, 'jsmpeg');
            await relayPlays();
            const first = relay;
            await ticks(8, () => first.decode()); // a relay that keeps sending keeps playing
            check(canvas() && !first.destroyed && sound() === 'Mute', 'a relay that sends frames keeps playing');
            if (cause === 'closed socket') {
                first.source.socket.readyState = 3;
                await ticks(1);
            } else {
                await ticks(4);
                check(canvas() && !first.destroyed, 'under 10 s without a frame is not a failure');
                await ticks(1);
            }
            check(first.destroyed, 'the failed relay is released');
            relayStill();
            fire(4000);
            await settle();
            check(relay !== first, 'the relay is tried again');
            await relayPlays();
        });
    }
    // 12-23 (#1754 review): the player script's load is inside the start's 10 s, and its failure is retried over the still.
    await run('relay script that never arrives falls back and retries', async () => {
        const fake = window.JSMpeg;
        delete window.JSMpeg;
        try {
            await mount(null, '', false, 'jsmpeg');
            check(!canvas() && !sound(), 'no relay before its script');
            fire(10000);
            await settle();
            relayStill();
            window.JSMpeg = fake;
            fire(4000);
            await settle();
            relayPending();
            await relayPlays();
        } finally { window.JSMpeg = fake; }
    });
    // 12-23 (#1754 review): an endpoint that names no relay (no channel for the stream) is no relay: port 9710 is another's.
    for (const preview of [null, playlist]) {
        await run('relay endpoint without a port ' + (preview ? 'plays the preview' : 'shows stills'), async () => {
            window.relay = null;
            await mount(preview, '', false, 'jsmpeg', { videoPort: null });
            check(!window.relay && !canvas(), 'no relay opened on a guessed port');
            if (preview) await playable();
            else still();
        });
    }
    // 12-23 (#1754 review): the poll's endpoint is the stream's relay now (a channel made after the card loaded, or made
    // again on other ports); a retry of the address the card first got opens a dead port or another stream's.
    for (const from of [null, 9710]) {
        await run('relay endpoint ' + (from ? 'moved' : 'appeared') + ' on the poll', async () => {
            await mount(null, '', false, 'jsmpeg', { videoPort: from });
            const first = window.relay;
            if (from) await relayPlays();
            else still();
            stream.endpoint = { videoPort: 9714, wsUrl: 'ws://relay.invalid:9714' };
            fire(30000);
            await settle();
            if (!from) await ask();   // the live picture that was on moves by itself; a thumbnail waits for a hand
            check(window.relay !== first && relay.url === 'ws://relay.invalid:9714', 'the relay is opened where the stream is now');
            check(!first || first.destroyed, 'the old relay is released');
            relayPending();
            await relayPlays();
            fire(30000);
            await settle();
            check(canvas() && !relay.destroyed && sound() === 'Mute', 'an unchanged endpoint keeps playing');
        });
    }
    await run('relay paused out of view is not timed out', async () => {
        await mount(null, '', false, 'jsmpeg');
        await relayPlays();
        const first = relay;
        intersect(false);
        await settle();
        await ticks(8);
        intersect(true);
        await settle();
        await ticks(4);
        check(relay === first && !first.destroyed && canvas() && sound() === 'Mute', 'paused time does not count');
    });
    for (const cause of ['Next', 'Hide', 'page exit', 'hidden tab', 'offscreen']) {
        await run('pending relay ' + cause, async () => {
            await mount(null, '', false, 'jsmpeg');
            const pending = relay;
            if (cause === 'Next') {
                window.nextRequest = new Promise(() => {});
                one('.hf-next').click();
            }
            if (cause === 'Hide') one('.hf-hide').click();
            if (cause === 'page exit') document.dispatchEvent(new CustomEvent('ov:page', { detail: { page: 'watch' } }));
            if (cause === 'hidden tab') {
                Object.defineProperty(document, 'hidden', { configurable: true, value: true });
                document.dispatchEvent(new Event('visibilitychange'));
            }
            if (cause === 'offscreen') intersect(false);
            await settle();
            check(pending.destroyed && !canvas(), 'cancel and release the pending relay immediately');
            pending.decode();
            await settle();
            await ticks(5);
            fire(4000);
            await settle();
            check(!canvas() && !sound() && relay === pending, 'a late frame or tick revived a cancelled relay');
            if (cause === 'hidden tab') {
                Object.defineProperty(document, 'hidden', { configurable: true, value: false });
                document.dispatchEvent(new Event('visibilitychange'));
            }
            if (cause === 'offscreen') intersect(true);
            if (['hidden tab', 'offscreen'].includes(cause)) {
                await settle();
                check(relay !== pending, 'a fresh relay when back in view');
                relayPending();
                await relayPlays();
            }
        });
    }
    await run('late playlist and withdrawal', async () => {
        await mount(null);
        still();
        await refresh(playlist);
        still();   // a playlist that comes later plays no more by itself than one that was there
        await ask();
        await playable();
        await refresh(null);
        still();
    });
    await run('withdraw mounted playlist', async () => {
        await mount();
        await playable();
        await refresh(null);
        still();
    });
    await run('pinned stream gains a blur label', async () => {
        await mount();
        await playable();
        stream.label = 'spoilers';
        await refresh(playlist);
        OVLabels.apply();
        await settle();
        still();
        one('.ov-labels-gate').click();
        await settle();
        await ask();
        await playable();
    });
    await run('previous release app.js: Show starts the player', async () => {
        window.previousRelease = true;
        try {
            await mount(playlist, 'spoilers');
            check(one('.hf').getAttribute('data-ov-labels-state') === 'blur', 'Shared blurs it');
            still();
            one('.ov-labels-gate').click();
            await settle();
            await ask();
            await playable();
        } finally { window.previousRelease = false; }
    });
    for (const native of [false, true]) {
        const protocol = native ? 'native HLS' : 'hls.js';
        await run(protocol + ' pending first frame', async () => {
            await mount(playlist, '', native);
            check(video() && !sound(), 'pending playback has no sound control');
            await refresh(null);
            still();
        });
        await run(protocol + ' silent start', async () => {
            await mount(playlist, '', native);
            const pending = video();
            pending.dispatchEvent(new Event('loadedmetadata'));
            pending.dispatchEvent(new Event('loadeddata')); // audio/metadata alone is not a video frame
            await settle();
            fire(8000);
            await settle();
            fire(10000);
            await settle();
            if (!native) {
                // hls.js stalled: the browser's own HLS gets its turn with a deadline of its own.
                const fallback = video();
                check(fallback && fallback !== pending && !fallback.engine, 'a stalled hls.js start falls back to native HLS');
                fire(10000);
                await settle();
            }
            still();
            await frame(pending);
            still();
        });
        await run(protocol + ' playback failure', async () => {
            await mount(playlist, '', native);
            video().dispatchEvent(new Event('loadedmetadata'));
            await playable();
            if (native) video().dispatchEvent(new Event('error'));
            else video().engine.dispatchEvent(new CustomEvent('error', { detail: { fatal: true } }));
            await settle();
            still();
        });
    }
    // 12-21 review (1): a device with both engines tries native HLS when hls.js stalls or fails before a frame.
    await run('hls.js stall falls back to native HLS', async () => {
        await mount(playlist);
        const first = video();
        check(first?.engine, 'hls.js goes first');
        fire(10000);
        await settle();
        check(!first.isConnected && first.engine.destroyed, 'the stalled hls.js player is released');
        const fallback = video();
        check(fallback && !fallback.engine && fallback.src === playlist, 'native HLS plays the same playlist');
        await playable();
    });
    await run('hls.js fatal error before a frame falls back to native HLS', async () => {
        await mount(playlist);
        video().engine.dispatchEvent(new CustomEvent('error', { detail: { fatal: true } }));
        await settle();
        const fallback = video();
        check(fallback && !fallback.engine && fallback.src === playlist, 'native HLS after a fatal hls.js error');
        await playable();
    });
    // 12-21 review (2): a transient failure before the first frame is retried; a cancelled card is not revived.
    for (const native of [false, true]) {
        await run((native ? 'native HLS' : 'hls.js') + ' pre-frame failure retries', async () => {
            await mount(playlist, '', native);
            if (!native) {
                video().engine.dispatchEvent(new CustomEvent('error', { detail: { fatal: true } }));
                await settle();
            }
            video().dispatchEvent(new Event('error'));
            await settle();
            still();
            fire(4000);
            await settle();
            check(video() && one('.hf-frame'), 'the playlist is tried again over the still');
            await playable();
        });
    }
    for (const cause of ['withdrawal', 'Next', 'Hide', 'page exit', 'hidden tab', 'offscreen']) {
        await run('failed start then ' + cause, async () => {
            await mount(playlist, '', true);
            video().dispatchEvent(new Event('error'));
            await settle();
            still();
            if (cause === 'withdrawal') await refresh(null);
            if (cause === 'Next') {
                window.nextRequest = new Promise(() => {});
                one('.hf-next').click();
            }
            if (cause === 'Hide') one('.hf-hide').click();
            if (cause === 'page exit') document.dispatchEvent(new CustomEvent('ov:page', { detail: { page: 'watch' } }));
            if (cause === 'hidden tab') {
                Object.defineProperty(document, 'hidden', { configurable: true, value: true });
                document.dispatchEvent(new Event('visibilitychange'));
            }
            if (cause === 'offscreen') intersect(false);
            await settle();
            fire(4000);
            await settle();
            check(!video(), 'a cancelled card started a player again');
            if (cause === 'hidden tab') {
                Object.defineProperty(document, 'hidden', { configurable: true, value: false });
                document.dispatchEvent(new Event('visibilitychange'));
            }
            if (cause === 'offscreen') intersect(true);
            if (['hidden tab', 'offscreen'].includes(cause)) {
                await settle();
                check(video(), 'back in view, the broken preview is tried again');
                await playable();
            }
        });
    }
    // Plan 68: an OBS (RTMP) card waits for the relay's first frame like HLS, retries a silent or failing relay, and
    // releases a pending relay on every cancellation.
    const flvError = v => v.engine.dispatchEvent(new CustomEvent('error', { detail: ['NetworkError', 'Exception'] }));
    await run('FLV pending until the first frame', async () => {
        await mount(null, '', false, 'rtmp');
        const pending = video();
        check(pending?.engine && getComputedStyle(pending).visibility === 'hidden' && !sound(), 'a pending relay is hidden and has no sound control');
        await playable();
    });
    await run('FLV silent relay falls back and retries', async () => {
        await mount(null, '', false, 'rtmp');
        const pending = video();
        fire(10000);
        await settle();
        check(!pending.isConnected && pending.engine.destroyed, 'a relay with no frame in 10 s is released');
        still();
        const img = one('.hf-frame');
        fire(4000);
        await settle();
        const retry = video();
        check(retry && retry !== pending && img.isConnected && getComputedStyle(retry).visibility === 'hidden', 'the retry keeps the still until its first frame');
        await frame(retry);
        check(!img.isConnected, 'the first frame replaces the still');
    });
    await run('FLV error before a frame retries', async () => {
        await mount(null, '', false, 'rtmp');
        flvError(video());
        await settle();
        still();
        fire(4000);
        await settle();
        await playable();
    });
    await run('FLV error while playing retries', async () => {
        await mount(null, '', false, 'rtmp');
        await playable();
        flvError(video());
        await settle();
        still();
        fire(4000);
        await settle();
        await playable();
    });
    // 12-22 recheck of #1717: a player paused while the card was away (scrolled off, a hidden tab) resumes at the live
    // edge, not as far behind live as the pause lasted (flv.js and HLS kept the old position for good).
    for (const kind of ['FLV', 'hls.js', 'native HLS']) {
        for (const cause of ['offscreen', 'hidden tab']) {
            await run(kind + ' resume after ' + cause + ' goes to the live edge', async () => {
                if (kind === 'FLV') await mount(null, '', false, 'rtmp');
                else await mount(playlist, '', kind === 'native HLS');
                const v = video();
                await frame(v);
                let at = 10;
                const ranges = { length: 1, start: () => 0, end: () => 60 };
                Object.defineProperties(v, {
                    currentTime: { configurable: true, get: () => at, set: (t) => { at = t; } },
                    buffered: { configurable: true, value: ranges },
                    seekable: { configurable: true, value: ranges },
                });
                const away = (gone) => {
                    if (cause === 'offscreen') { intersect(!gone); return; }
                    Object.defineProperty(document, 'hidden', { configurable: true, value: gone });
                    document.dispatchEvent(new Event('visibilitychange'));
                };
                away(true);
                await settle();
                away(false);
                await settle();
                check(video() === v && sound() === 'Unmute', 'the same player resumes');
                check(at > 50 && at < 60, 'resumed ' + (60 - at) + ' s behind live');
            });
        }
    }
    for (const cause of ['Next', 'Hide', 'page exit', 'hidden tab', 'offscreen']) {
        await run('FLV pending ' + cause, async () => {
            await mount(null, '', false, 'rtmp');
            const pending = video();
            if (cause === 'Next') {
                window.nextRequest = new Promise(() => {});
                one('.hf-next').click();
            }
            if (cause === 'Hide') one('.hf-hide').click();
            if (cause === 'page exit') document.dispatchEvent(new CustomEvent('ov:page', { detail: { page: 'watch' } }));
            if (cause === 'hidden tab') {
                Object.defineProperty(document, 'hidden', { configurable: true, value: true });
                document.dispatchEvent(new Event('visibilitychange'));
            }
            if (cause === 'offscreen') intersect(false);
            await settle();
            check(!pending.isConnected && pending.engine.destroyed, 'cancel and release the pending relay immediately');
            await frame(pending);
            flvError(pending);
            await settle();
            fire(4000);
            await settle();
            check(!sound() && !video(), 'a late relay event revived a cancelled card');
            if (cause === 'hidden tab') {
                Object.defineProperty(document, 'hidden', { configurable: true, value: false });
                document.dispatchEvent(new Event('visibilitychange'));
            }
            if (cause === 'offscreen') intersect(true);
            if (['hidden tab', 'offscreen'].includes(cause)) {
                await settle();
                check(video() !== pending, 'a fresh relay after visibility recovery');
                await playable();
            }
        });
    }
    // 12-22 review (2): flv.js's script load is part of the start, so a load that stalls ends at the 10 s deadline.
    // 12-22 second review (2): the deadline retires the stalled script, and the retry asks the server again under a URL
    // of its own (a new element for the same URL would rejoin the hung request); the retired load arriving late starts
    // nothing.
    await run('FLV stalled script load is retired and asked for again', async () => {
        const flv = window.flvjs;
        const sel = 'script[data-hf-src="/js/vendor/flv-1.6.2.min.js"]';
        const asked = async (min) => (await fetch('/flv-asked?min=' + min)).json();
        try {
            delete window.flvjs;
            await asked(0);
            await mount(null, '', false, 'rtmp');
            const first = one(sel);
            check(first && !video(), 'the relay waits for flv.js');
            fire(10000);
            await settle();
            check(!first.isConnected, 'the start deadline retires the stalled script');
            still();
            fire(4000);
            await settle();
            const retry = one(sel);
            check(retry && retry !== first && document.querySelectorAll(sel).length === 1 && !video(), 'the retry loads a fresh script element');
            const urls = await asked(2);
            check(urls.length === 2 && urls[0] !== urls[1], 'the retry makes a request of its own, got: ' + urls.join(' '));
            window.flvjs = flv;
            first.dispatchEvent(new Event('load'));
            await settle();
            check(!video() && one('.hf-frame'), 'the retired load arriving late started nothing');
            retry.dispatchEvent(new Event('load'));
            await settle();
            await playable();
        } finally {
            window.flvjs = flv;
            document.querySelectorAll(sel).forEach(s => s.remove());
        }
    });
    // 12-22 second review (1): a start is a frame and an accepted play(), in either order; a refusal that lands with the
    // frame (the same checkpoint, before the card could promote it) fails the start instead of being lost.
    const showFrame = v => {
        Object.defineProperties(v, {
            readyState: { configurable: true, value: 2 }, videoWidth: { configurable: true, value: 320 },
            videoHeight: { configurable: true, value: 180 },
        });
        v.dispatchEvent(new Event('loadeddata'));
    };
    const realPlay = HTMLMediaElement.prototype.play;
    const deferPlays = () => {
        const plays = new Map();
        HTMLMediaElement.prototype.play = function () { return new Promise((resolve, reject) => plays.set(this, { resolve, reject })); };
        return plays;
    };
    const pending = (v, why) => check(v?.isConnected && getComputedStyle(v).visibility === 'hidden' && !sound(), why);
    for (const kind of ['FLV', 'hls.js']) {
        const start = () => (kind === 'FLV' ? mount(null, '', false, 'rtmp') : mount(playlist));
        await run(kind + ' frame, then play accepted', async () => {
            try {
                const plays = deferPlays();
                await start();
                const v = video();
                check(plays.has(v), 'the player asked to play');
                showFrame(v);
                await settle();
                pending(v, 'a frame while play() is unsettled is not a start');
                plays.get(v).resolve();
                await settle();
                check(video() === v && getComputedStyle(v).visibility === 'visible' && sound() === 'Unmute', 'frame and accepted play promote the player');
            } finally {
                HTMLMediaElement.prototype.play = realPlay;
            }
        });
        await run(kind + ' play accepted, then frame', async () => {
            try {
                const plays = deferPlays();
                await start();
                const v = video();
                plays.get(v).resolve();
                await settle();
                pending(v, 'an accepted play() without a frame is not a start');
                showFrame(v);
                await settle();
                check(video() === v && getComputedStyle(v).visibility === 'visible' && sound() === 'Unmute', 'accepted play and frame promote the player');
            } finally {
                HTMLMediaElement.prototype.play = realPlay;
            }
        });
        await run(kind + ' play refused with the frame', async () => {
            try {
                const plays = deferPlays();
                await start();
                const v = video();
                showFrame(v);
                plays.get(v).reject(new DOMException('autoplay refused', 'NotAllowedError'));
                await settle();
                check(!v.isConnected && v.engine.destroyed && !sound(), 'a refusal with the frame releases the start, no sound control');
                if (kind === 'FLV') {
                    still();
                    HTMLMediaElement.prototype.play = realPlay;
                    fire(4000);
                    await settle();
                } else {
                    // hls.js refused: the browser's own HLS gets its turn, still a start of its own.
                    const fallback = video();
                    pending(fallback, 'the native HLS fallback waits for its own start');
                    plays.get(fallback).resolve();
                    HTMLMediaElement.prototype.play = realPlay;
                }
                await playable();
            } finally {
                HTMLMediaElement.prototype.play = realPlay;
            }
        });
    }
    // 12-22 review (3): a refused play() keeps the still (no paused frame with a sound control) and the card retries.
    await run('FLV autoplay refusal keeps the still', async () => {
        const proto = HTMLMediaElement.prototype;
        const play = proto.play;
        try {
            proto.play = async function () { window.refused = this; throw new DOMException('autoplay refused', 'NotAllowedError'); };
            await mount(null, '', false, 'rtmp');
            await settle();
            const pending = window.refused;
            check(pending?.engine, 'the relay asked to play');
            check(!pending?.isConnected && pending.engine.destroyed, 'a refused start is released');
            still();
            await frame(pending);
            still();
            proto.play = play;
            fire(4000);
            await settle();
            await playable();
        } finally {
            proto.play = play;
        }
    });
    // 12-22 review (4): a decoder that throws while it is built or torn down leaves nothing behind.
    await run('FLV decoder construction failure', async () => {
        const create = flvjs.createPlayer;
        try {
            flvjs.createPlayer = () => { throw new Error('decoder construction failed'); };
            await mount(null, '', false, 'rtmp');
            check(!one('.hf-media video'), 'no hidden video is left behind');
            still();
            flvjs.createPlayer = create;
            fire(4000);
            await settle();
            await playable();
        } finally {
            flvjs.createPlayer = create;
        }
    });
    for (const cause of ['Hide', 'deadline']) {
        await run('FLV unload failure on ' + cause, async () => {
            const create = flvjs.createPlayer;
            try {
                flvjs.createPlayer = (...args) => Object.assign(create(...args), {
                    unload() { throw new Error('unload failed'); },
                    detachMediaElement() { this.detached = true; },
                });
                await mount(null, '', false, 'rtmp');
                const pending = video();
                if (cause === 'Hide') one('.hf-hide').click();
                else fire(10000);
                await settle();
                check(!pending.isConnected && pending.engine.detached && pending.engine.destroyed, 'every teardown step runs past a failing unload');
                flvjs.createPlayer = create;
                if (cause === 'deadline') {
                    still();
                    fire(4000);
                    await settle();
                    await playable();
                }
            } finally {
                flvjs.createPlayer = create;
            }
        });
    }
    // 12-21 review (3): a late playlist leaves the still as the picture until the video has a frame.
    await run('late playlist keeps the still until the first frame', async () => {
        await mount(null);
        still();
        const img = one('.hf-frame');
        await refresh(playlist);
        await ask();
        const pending = video();
        check(img.isConnected && pending && getComputedStyle(pending).visibility === 'hidden', 'the still stays the picture while the playlist starts');
        await frame(pending);
        check(!img.isConnected && getComputedStyle(pending).visibility === 'visible', 'the first frame replaces the still');
    });
    for (const cause of ['withdrawal', 'replacement', 'Next', 'Hide', 'page exit', 'hidden tab', 'offscreen']) {
        await run('pending ' + cause, async () => {
            await mount();
            const pending = video();
            if (cause === 'withdrawal') await refresh(null);
            if (cause === 'replacement') await refresh(playlist + '?part=2');
            if (cause === 'Next') {
                window.nextRequest = new Promise(() => {});
                one('.hf-next').click(); // the old frame arrives before the next API response
            }
            if (cause === 'Hide') one('.hf-hide').click();
            if (cause === 'page exit') document.dispatchEvent(new CustomEvent('ov:page', { detail: { page: 'watch' } }));
            if (cause === 'hidden tab') {
                Object.defineProperty(document, 'hidden', { configurable: true, value: true });
                document.dispatchEvent(new Event('visibilitychange'));
            }
            if (cause === 'offscreen') intersect(false);
            await settle();
            check(!pending.isConnected && pending.engine.destroyed, 'cancel and release the pending decoder immediately');
            await frame(pending);
            check(!sound(), 'late event installed a stale sound control');
            if (cause === 'withdrawal') still();
            if (cause === 'hidden tab') {
                Object.defineProperty(document, 'hidden', { configurable: true, value: false });
                document.dispatchEvent(new Event('visibilitychange'));
            }
            if (cause === 'offscreen') intersect(true);
            if (['replacement', 'hidden tab', 'offscreen'].includes(cause)) {
                await settle();
                check(video() !== pending, 'fresh decoder after replacement or visibility recovery');
                await playable();
            }
        });
    }
    return failures;
}

(async () => {
    const server = app.listen(0, '127.0.0.1');
    await new Promise(resolve => server.once('listening', resolve));
    let browser;
    try {
        browser = await h.launch({ args: localChromeArgs });
        const failures = [];
        for (const width of [390, 1280]) {
            for (const theme of ['paper', 'vibe']) {
                const ctx = await browser.newContext();
                const page = await h.openPage(browser, ctx, { width, height: 900 });
                await gotoReady(page, 'http://127.0.0.1:' + server.address().port + '/?theme=' + theme);
                const errors = await page.evaluate('(' + exercise + ')()');
                failures.push(...errors.map(e => width + '/' + theme + ' ' + e));
                await ctx.dispose();
            }
        }
        assert.equal(failures.length, 0, [...new Set(failures.map(f => f.slice(f.indexOf(' ') + 1)))].join('\n'));
        console.log('home-featured-playback-chrome: label, sound, first-frame, fallback, retry, still and cancellation matrix (HLS, FLV and JSMPEG relay) at 390/1280 in Paper/Vibe');
    } finally {
        await browser?.close();
        server.closeAllConnections();
        server.close();
    }
})().catch(err => { console.error(err); process.exitCode = 1; });
