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
    window.ovLabelsAttr = s => s.label ? ' data-ov-labels="' + s.label + '"' : '';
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
    const mount = async (preview = playlist, label = '', native = false, protocol = 'webrtc') => {
        if (sound() === 'Mute') one('.hf-sound').click();
        homeFeatured.stop();
        localStorage.removeItem('ov_home_featured_off');
        window.nextRequest = null;
        window.nativeHls = native;
        Object.defineProperty(document, 'hidden', { configurable: true, value: false });
        window.stream = { id: 1, username: 'fixture', title: 'Live', protocol, endpoint: { videoPort: 9710 }, preview_url: preview, label };
        homeFeatured.boot(true);
        await settle();
        OVLabels.apply();
        await settle();
    };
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
        await playable();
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
    // 12-21 review (3): a late playlist leaves the still as the picture until the video has a frame.
    await run('late playlist keeps the still until the first frame', async () => {
        await mount(null);
        still();
        const img = one('.hf-frame');
        await refresh(playlist);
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
        console.log('home-featured-playback-chrome: label, sound, first-frame, fallback, retry, still and cancellation matrix (HLS and JSMPEG relay) at 390/1280 in Paper/Vibe');
    } finally {
        await browser?.close();
        server.closeAllConnections();
        server.close();
    }
})().catch(err => { console.error(err); process.exitCode = 1; });
