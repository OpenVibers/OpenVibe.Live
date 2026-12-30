'use strict';
/**
 * M7-PIP part 3 (owner, 12-20) + review FIX rounds 1-2 on Live#1630, in real Chrome on the house
 * browser harness (the same harness the other hosted Chrome tests run on, so this runs hosted too):
 *   - where the browser has no picture-in-picture API (Firefox), the pop-out button opens the chosen
 *     camera's own small player window (/embed/<username>?stream=<id>, about 480x270) from the click,
 *     the in-page box steps aside torn down (never received twice), a second ask brings the window
 *     forward, and closing it brings back exactly one session — even when a parked reconnect fires between
 *     the window closing and the close check (round 2), and none when the PiPs are torn down meanwhile;
 *   - the embed really loads (a second page navigates to the exact URL the opener built): it plays the
 *     exact stream or shows unavailable — never an unrelated live feed — and starts with sound when
 *     the camera was audible, independent of Listen;
 *   - Listen (main muted), the camera's actual mute choice, and keyboard focus survive the round trip
 *     whether launched by P or by the button, so the next P works;
 *   - a blocked pop-up shows its note even on a compact box, and a legacy card (no username, no native
 *     API) offers no pop-out and does not swallow the P key.
 * The harness stubs the shared float engine and the FLV player (presence and connections asserted, not
 * decoded frames) and the embed's player; window.open is stubbed with a controllable fake window.
 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const h = require('openvibe-shared/browser-harness');
const { BUILTIN_THEMES } = require('openvibe-shared/builtin-themes');
const embedHtml = require('../server/streaming/channel-embed').html;
const { captureTimer, gotoReady, localChromeArgs } = require('./helpers/chrome-ready');

if (process.env.OV_SKIP_BROWSER === '1' || !h.findChrome()) { console.log('stream-pip-popout-chrome: skipped (no Chrome)'); process.exit(0); }

const root = path.join(__dirname, '..');
const pipJs = fs.readFileSync(path.join(root, 'public/js/stream-pip.js'), 'utf8');
const pipCss = fs.readFileSync(path.join(root, 'public/css/features/pip.css'), 'utf8');
const embedJs = fs.readFileSync(path.join(root, 'public/js/channel-embed.js'), 'utf8');
const playerJs = fs.readFileSync(path.join(root, 'public/js/stream-player.js'), 'utf8');
const dvrJs = fs.readFileSync(path.join(root, 'public/js/dvr-time.js'), 'utf8');
const wakeJs = fs.readFileSync(path.join(root, 'public/js/ov-wake.js'), 'utf8');

const page = (theme) => `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>PiP pop-out</title>
<style>:root{${Object.entries(theme.variables).map(([k, v]) => k + ':' + v).join(';')}}body{margin:0;background:var(--bg-primary);font:14px system-ui}#video-container{position:relative;width:min(960px,100%);height:540px;background:#111}</style>
<div id="video-container"><video id="main" muted playsinline></video></div>
<script>
window.OVFloat = { attach(el, opts) {
    const geom = { x: .6, y: .65, w: .25, mode: 'dock', tuck: null, muted: true, at: 0 };
    el.style.position = 'absolute'; el.style.right = '12px'; el.style.top = '62%'; el.style.width = 'min(300px,80%)'; el.style.height = '170px';
    opts.frame && opts.frame.appendChild(el);
    return { geom: () => ({ ...geom }), set(p) { Object.assign(geom, p); },
        settle() {}, save() {}, destroy() {}, tuck() {}, untuck() {}, reset() {}, toggleMode() {}, setAspect() {}, metrics: () => ({ rw: 960 }) };
} };
window.__flv = { created: [], destroyed: 0 };
window.flvjs = { isSupported: () => true, Events: { ERROR: 'error' },
    createPlayer(cfg) { window.__flv.created.push(cfg.url);
        const player = { handlers: {}, on(ev, fn) { this.handlers[ev] = fn; }, attachMediaElement() {}, load() {},
            destroy() { window.__flv.destroyed++; } };
        window.__lastFlv = player; return player; } };
window.__fireFlvError = () => { const pl = window.__lastFlv; if (pl && pl.handlers.error) pl.handlers.error(); };
window.__opens = []; window.__blockOpen = false;
window.open = (url, name, features) => {
    if (window.__blockOpen) return null;
    const win = { closed: false, focused: 0, close() { this.closed = true; }, focus() { this.focused++; } };
    window.__opens.push({ url, name, features, win });
    return win;
};
window.__pipPayload = [{ source_msid: 222, title: 'Cam2', username: 'alex', slug: null, stream_id: 900, live: true, protocol: 'rtmp', defaults: { x: .7, y: .7, w: .25 }, muted: true }];
window.fetch = async () => ({ ok: true, json: async () => ({ pips: JSON.parse(JSON.stringify(window.__pipPayload)) }) });
</script>
<style>${pipCss}</style>
<script>${pipJs}</script>`;

// The embed page the pop-out window loads: the real channel-embed.js over a stubbed channel + player.
let embedStreams = [];
const embedFixture = () => `
window.__started = []; window.__destroyed = 0;
window.initPlayer = (s) => { window.__started.push(s.id); };
window.destroyPlayer = () => { window.__destroyed++; };
window.fetch = async () => ({ ok: true, json: async () => ({ streams: ${JSON.stringify(embedStreams)}, channel: { username: 'alex', display_name: 'Alex', avatar_url: '' } }) });
`;

// Install fake media in the document that uses it; a child document need not inherit the top page’s CDP preload.
function seedAudio() {
    localStorage.setItem('openvibe_player_muted', '1');
    localStorage.setItem('openvibe_player_volume', '0');
    window.__audio = { id: 900, started: [], writes: [], blocked: location.search.includes('&blocked=1') };
    window.OVPlayerPrefs = { _state: () => ({ v: { mute: true, volume: 0 } }),
        get: (key) => key === 'mute' ? true : 0, set: (...args) => window.__audio.writes.push(args) };
    const fetchNative = window.fetch.bind(window);
    window.fetch = (url, ...args) => String(url).startsWith('/api/streams/channel/')
        ? Promise.resolve(Response.json({ streams: [{ id: window.__audio.id, is_live: true,
            managed_stream_id: 222, protocol: 'rtmp', endpoint: { flv_url: '/camera.flv' } }],
            channel: { username: 'alex' } })) : fetchNative(url, ...args);
    window.flvjs = { isSupported: () => true, Events: { ERROR: 'error' },
        createPlayer() {
            let video;
            return { attachMediaElement(el) {
                video = el;
                Object.defineProperty(video, 'currentSrc', { get: () => location.origin + '/camera.flv', configurable: true });
                video.play = () => !video.muted && window.__audio.blocked
                    ? Promise.reject(new DOMException('No gesture yet', 'NotAllowedError')) : Promise.resolve();
            }, load() { video.style.display = 'block'; },
            play() { window.__audio.started.push(window.__audio.id); return video.play(); },
            pause() {}, unload() {}, detachMediaElement() {}, destroy() {} };
        } };
}

const themes = BUILTIN_THEMES.filter(({ id }) => id === 'paper' || id === 'vibe');
const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    if (url.pathname === '/framed') {
        res.setHeader('Content-Type', 'text/html');
        return res.end('<meta name="viewport" content="width=device-width,initial-scale=1"><iframe style="width:100%;height:270px" src="/embed/alex?source=222&sound=1&audioFixture=1"></iframe>');
    }
    if (url.pathname.startsWith('/embed/')) {
        res.setHeader('Content-Type', 'text/html');
        res.setHeader('Referrer-Policy', 'no-referrer');
        const html = embedHtml();
        if (!url.searchParams.has('audioFixture')) return res.end(html);
        // Pick the real player assets from the request itself, not an optional Referer header.
        return res.end(html.replace('</head>', '<script>(' + seedAudio.toString() + ')();</script></head>')
            .replace('/js/dvr-time.js', '/js/dvr-time.js?audioFixture=1')
            .replace('/js/ov-wake.js', '/js/ov-wake.js?audioFixture=1')
            .replace('/js/stream-player.js', '/js/stream-player.js?audioFixture=1'));
    }
    const audioFixture = url.searchParams.has('audioFixture');
    const js = {
        '/js/dvr-time.js': audioFixture ? dvrJs : '',
        '/js/ov-wake.js': audioFixture ? wakeJs : '',
        '/js/stream-player.js': audioFixture ? playerJs : embedFixture(),
        '/js/channel-embed.js': embedJs,
    };
    if (Object.hasOwn(js, url.pathname)) {
        res.setHeader('Content-Type', 'text/javascript');
        res.setHeader('Cache-Control', 'no-store');
        return res.end(js[url.pathname]);
    }
    res.setHeader('Content-Type', 'text/html');
    if (/^\/shared\/theme-(season\.css|first\.js)$/.test(url.pathname)) { req.url = req.url.replace(/^\/shared/, ''); return require('openvibe-shared/serve').handler()(req, res, () => { res.statusCode = 404; res.end(); }); }   // as Live serves them (server/web/theme-paint.js)
    res.end(page(themes.find(({ id }) => id === url.searchParams.get('theme')) || themes[0]));
});
const ev = (p, expr) => p.evaluate(expr);

// Real embed HTML, player, selection and polling. Only media transport and its
// autoplay result are controlled so neither a camera nor external network is needed.
async function audioFlow(width, theme, base, context, browser, handoffs) {
    const p = await h.openPage(browser, context, { width, height: 800 });
    const L = `${width}px ${theme}`, embed = '/embed/alex?source=222&audioFixture=1';
    try {
        if (width === 390) await p.send('Emulation.setTouchEmulationEnabled', { enabled: true });
        await captureTimer(p, { kind: 'interval', name: 'load', period: 15000, manual: true });
        const snap = (frame = false) => ev(p, `(() => {
            const w = ${frame ? "document.querySelector('iframe')?.contentWindow" : 'window'}, v = w?.document.getElementById('video-element');
            if (!v || !w.__audio) return null;
            return { started: w.__audio.started, muted: v.muted, volume: v.volume,
                choice: w.OVChannelEmbedMuted, writes: w.__audio.writes,
                saved: [w.localStorage.getItem('openvibe_player_muted'), w.localStorage.getItem('openvibe_player_volume')] };
        })()`);
        const wait = (check) => h.eventually(check, { timeout: 9000, every: 50 });
        const quiet = (view) => [view.muted, view.choice, view.writes, view.saved];
        const restart = async () => {
            assert.equal(await ev(p, '(++window.__audio.id, window.advanceFixtureTimer())'), true);
            await wait(async () => assert.deepEqual((await snap()).started, [900, 901], `${L}: same camera actually restarted`));
        };
        const assertAudible = async () => {
            const view = await snap();
            assert.deepEqual(quiet(view), [false, false, [], ['1', '0']], `${L}: actual and local sound on; account and legacy settings unchanged`);
            assert.equal(view.volume, 0.75, `${L}: a saved zero does not silence explicit popup sound`);
        };
        const clickSound = async (selector) => {
            const point = await ev(p, `(() => {
                const target = document.querySelector(${JSON.stringify(selector)});
                if (!target) return null;
                const r = target.getBoundingClientRect(), x = r.x + r.width / 2, y = r.y + r.height / 2;
                return { x, y, hit: target.contains(document.elementFromPoint(x, y)) };
            })()`);
            assert.ok(point?.hit, `${L}: ${selector} is an actual pointer target`);
            const { x, y } = point;
            if (width === 390) {
                await p.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y }] });
                await p.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
            } else {
                await p.send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1 });
                await p.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 });
            }
        };

        await gotoReady(p, new URL(embed, base).href);
        await wait(async () => assert.ok(await ev(p, "!!document.querySelector('#muted-hint')"), `${L}: Sound is off hint`));
        assert.deepEqual(quiet(await snap()), [true, true, [], ['1', '0']]);
        await clickSound('#muted-hint');
        await wait(async () => assert.equal((await snap()).muted, false, `${L}: Sound is off visibly switches the current video on`));
        await restart();
        await assertAudible();

        // Open the actual URLs generated by both controls, not an independently constructed sound flag.
        for (const [path, muted] of handoffs) {
            const target = new URL(path, base);
            target.searchParams.set('audioFixture', '1');
            await gotoReady(p, target.href);
            const confirm = async () => {
                if (!muted) await assertAudible();
                else assert.deepEqual(quiet(await snap()), [true, true, [], ['1', '0']], `${L}: mute preserved; no preference write`);
            };
            await wait(async () => {
                assert.deepEqual((await snap())?.started, [900]);
                await confirm();
            });
            await restart();
            await confirm();
        }

        await gotoReady(p, new URL(embed + '&sound=1&blocked=1', base).href);
        await wait(async () => assert.ok(await ev(p, "!!document.querySelector('#unmute-overlay')"), `${L}: blocked autoplay offers Tap for sound`));
        assert.deepEqual(quiet(await snap()), [true, false, [], ['1', '0']]);
        await ev(p, 'window.__audio.blocked = false');
        await clickSound('#unmute-overlay .unmute-pill');
        await wait(assertAudible);
        await restart();
        await assertAudible();

        await gotoReady(p, new URL('/framed', base).href);
        await wait(async () => {
            const view = await snap(true);
            assert.ok(view, `${L}: framed embed loaded its in-document audio fixture`);
            assert.deepEqual(view.started, [900], `${L}: framed embed started the requested camera`);
            assert.deepEqual(quiet(view), [true, true, [], ['1', '0']], `${L}: framed embed ignores popup Listen parameter`);
        });
        assert.deepEqual((p.state.errors || []).filter((e) => e.source === 'exception'), [], `${L}: no uncaught audio exceptions`);
        console.log(`popup audio ${L}: actual popup URLs, saved mute/zero, same camera restart, autoplay unlock, framed default mute, no writes`);
    } finally {
        await p.close();
    }
}

// Follow the actual video state independently of Listen. Verify both openers produce the same URL,
// then let the real embed/player above load each distinct handoff and restart its selected camera.
async function handoffChoices(p, width, theme, base) {
    const L = `${width}px ${theme}`, found = new Map();
    const wait = (check) => h.eventually(check, { timeout: 9000, every: 50 });
    const cameraMuted = () => ev(p, "document.querySelector('.ov-pip-video').muted");
    await captureTimer(p, { kind: 'interval', name: 'poll', period: 30000, manual: true });
    for (const keyboard of [false, true]) {
        for (const [choice, listen, mute, muted] of [
            ['ordinary mute', false, false, true], ['ordinary unmute', false, true, false],
            ['Listen audible', true, false, false], ['Listen then one manual mute', true, true, true],
        ]) {
            const label = `${L}, ${keyboard ? 'keyboard P' : 'button'}, ${choice}`;
            await gotoReady(p, base + '?theme=' + theme);
            await ev(p, `Object.defineProperty(document, 'pictureInPictureEnabled', { value: false, configurable: true });
                window.streamPip.attach({ id: 555, managed_stream_id: 111, pip_overlays: window.__pipPayload })`);
            await wait(async () => assert.equal(await ev(p, 'window.__flv.created.length'), 1, label));
            if (listen) await ev(p, "document.querySelector('[data-act=listen]').click()");
            if (mute) await ev(p, "document.querySelector('[data-act=mute]').click()");
            assert.strictEqual(await cameraMuted(), muted, `${label}: the camera should have this mute state before pop-out`);
            assert.strictEqual(await ev(p, "document.querySelector('[data-act=mute]').getAttribute('aria-pressed')"), String(!muted), label);
            await ev(p, keyboard
                ? `(() => { const box = document.querySelector('.ov-pip'); box.focus();
                    box.dispatchEvent(new KeyboardEvent('keydown', { key: 'P', bubbles: true, cancelable: true })); })()`
                : "document.querySelector('[data-act=popout]').click()");
            const path = await ev(p, 'window.__opens[0]?.url');
            assert.ok(path, `${label}: opens one popup`);
            const url = new URL(path, base);
            assert.strictEqual(url.searchParams.get('source'), '222', label);
            assert.strictEqual(url.searchParams.get('sound'), muted ? null : '1', `${label}: URL follows the actual camera mute choice`);
            found.set(path, muted);

            // The configured camera restarts while the popup is open. It reconnects once on return
            // with the same mute choice, even when Listen is still muting the main player.
            assert.ok(await ev(p, '(window.__pipPayload[0].stream_id = 905, window.advanceFixtureTimer())'), label);
            assert.strictEqual(await ev(p, 'window.__flv.created.length'), 1, `${label}: no in-page session while popped`);
            await ev(p, 'window.__opens[0].win.closed = true');
            await wait(async () => {
                const players = await ev(p, 'window.__flv.created');
                assert.deepEqual(players.map((url) => url.split('/').at(-1)), ['900.flv', '905.flv'], label);
                assert.strictEqual(await cameraMuted(), muted, `${label}: reconnect preserves the mute choice`);
            });
        }
    }
    assert.strictEqual(found.size, 2, `${L}: muted and audible exact popup URLs`);
    console.log(`popup handoff ${L}: four audio choices through button and P; one same-camera session on return`);
    return found;
}

async function flow(p, width, theme, base, context, browser) {
    const L = `${width}px ${theme}`;
    const box = () => ev(p, `document.querySelector('.ov-pip')`);
    const waitBox = async () => h.eventually(async () => assert.ok(await box(), 'box drawn'), { timeout: 9000, every: 50 });
    const loadEmbed = async (urlPath, streams) => {
        embedStreams = streams;
        const ep = await h.openPage(browser, context, { width: 480, height: 270 });
        try {
            await gotoReady(ep, new URL(urlPath, base).href, { timeout: 20000 });
            return ep;
        } catch (e) { await ep.close().catch(() => {}); throw e; }
    };

    // Native API present (Chrome): the button keeps its native wording.
    await ev(p, `window.streamPip.attach({ id: 555, managed_stream_id: 111, pip_overlays: window.__pipPayload })`);
    await waitBox();
    assert.match(await ev(p, `document.querySelector('[data-act="popout"]')?.title || ''`), /^Out of the browser/, `${L}: native wording where the API exists`);
    await ev(p, `window.streamPip.detach()`);

    // No native API (Firefox): fallback wording, and popping out works.
    await ev(p, `Object.defineProperty(document, 'pictureInPictureEnabled', { value: false, configurable: true });
        window.streamPip.attach({ id: 555, managed_stream_id: 111, pip_overlays: window.__pipPayload })`);
    await waitBox();
    assert.match(await ev(p, `document.querySelector('[data-act="popout"]')?.title || ''`), /^Open Cam2 in its own small window/, `${L}: fallback wording without the API`);
    const created0 = await ev(p, `window.__flv.created.length`);
    assert.ok(created0 >= 1, `${L}: the in-page session connected`);

    // Arm the round-2 race: a dropped session whose retry comes due while the page is hidden parks a
    // visibility retry (retryLater). The visibility wake is the deterministic trigger this branch has for
    // "something tries to reconnect" (its list poll runs every 30 s; the gate covers every trigger alike).
    await ev(p, `Object.defineProperty(document, 'hidden', { value: true, configurable: true }); window.__fireFlvError()`);
    await ev(p, `new Promise((r) => setTimeout(r, 2400))`);
    await ev(p, `Object.defineProperty(document, 'hidden', { value: false, configurable: true })`);

    // Listen first: it must survive the pop-out round trip — sound here, main muted.
    await ev(p, `document.querySelector('[data-act="listen"]').click()`);
    assert.strictEqual(await ev(p, `document.querySelector('.ov-pip-video').muted`), false, `${L}: listening: this PiP has sound`);
    assert.strictEqual(await ev(p, `document.getElementById('main').muted`), true, `${L}: listening: the main stream is muted`);

    // Button launch (focus on the button, as a real click leaves it): the embed window is asked for THIS
    // stream, with sound under Listen (round 2).
    await ev(p, `(() => { const b = document.querySelector('[data-act="popout"]'); b.focus(); b.click(); })()`);
    await h.eventually(async () => assert.ok(await ev(p, `document.querySelector('.ov-pip')?.classList.contains('is-popped')`), 'stepped aside'), { timeout: 9000, every: 50 });

    const opens = await ev(p, `window.__opens.map((o) => ({ url: o.url, name: o.name, features: o.features }))`);
    assert.strictEqual(opens.length, 1, `${L}: exactly one window opened`);
    assert.strictEqual(opens[0].url, '/embed/alex?stream=900&source=222&sound=1', `${L}: the embed is asked for this stream, with Listen's sound`);
    assert.match(opens[0].features, /width=480/, `${L}: about 480 wide`);
    assert.ok(await ev(p, `window.__flv.destroyed`) >= 1, `${L}: the in-page session stepped aside (torn down, not doubled)`);

    // The embed really loads that URL: two live streams, the asked-for one is SECOND — it must play 900
    // (not the first live feed), unmuted under Listen.
    {
        const ep = await loadEmbed(opens[0].url, [{ id: 901, is_live: true, title: 'Other' }, { id: 900, managed_stream_id: 222, is_live: true, title: 'Cam2' }]);
        await h.eventually(async () => assert.deepStrictEqual(await ev(ep, `window.__started`), [900], 'embed plays the exact stream'), { timeout: 9000, every: 50 });
        assert.strictEqual(await ev(ep, `document.getElementById('video-element').muted`), false, `${L}: the popup starts with Listen's sound`);
        await ep.close();
    }
    // And when the asked-for stream is gone (another feed live), the embed shows unavailable — it must
    // NOT fall back to the unrelated live stream.
    {
        const ep = await loadEmbed(opens[0].url, [{ id: 901, is_live: true, title: 'Other' }]);
        await h.eventually(async () => assert.strictEqual(await ev(ep, `document.getElementById('offline').style.display`), 'block', 'embed shows unavailable'), { timeout: 9000, every: 50 });
        assert.deepStrictEqual(await ev(ep, `window.__started`), [], `${L}: no fallback to an unrelated feed`);
        await ep.close();
    }

    // A replacement with a new broadcast ID (the same managed camera) starts in the same popup.
    {
        const ep = await loadEmbed(opens[0].url, [{ id: 901, managed_stream_id: 11, is_live: true }, { id: 905, managed_stream_id: 222, is_live: true }]);
        await h.eventually(async () => assert.deepStrictEqual(await ev(ep, `window.__started`), [905], 'embed follows the selected slot'), { timeout: 9000, every: 50 });
        await ep.close();
    }

    // Second ask while open (P, box focusable again for the gesture): focuses the window, opens no new one.
    await ev(p, `(() => { const el = document.querySelector('.ov-pip'); el.focus();
        el.dispatchEvent(new KeyboardEvent('keydown', { key: 'p', bubbles: true, cancelable: true })); })()`);
    await h.eventually(async () => assert.ok(await ev(p, `window.__opens[0].win.focused`) >= 1, 'window focused'), { timeout: 9000, every: 50 });
    assert.strictEqual(await ev(p, `window.__opens.length`), 1, `${L}: still one window`);

    // While popped, nothing reconnects behind the window's back (watchdog silence).
    const createdPopped = await ev(p, `window.__flv.created.length`);
    await ev(p, `new Promise((r) => setTimeout(r, 2200))`);
    assert.strictEqual(await ev(p, `window.__flv.created.length`), createdPopped, `${L}: no reconnect while popped out`);

    // Round-2 race: the window closes AND the parked visibility retry fires before the 500 ms close check.
    // The retry must be held: exactly one session may start — the restore — never two.
    await ev(p, `window.__opens[0].win.closed = true; document.dispatchEvent(new Event('visibilitychange'))`);
    await h.eventually(async () => assert.ok(!(await ev(p, `document.querySelector('.ov-pip')?.classList.contains('is-popped')`)), 'restored'), { timeout: 9000, every: 50 });
    await ev(p, `new Promise((r) => setTimeout(r, 1500))`);
    const createdAfterRace = await ev(p, `window.__flv.created.length`);
    assert.strictEqual(createdAfterRace, createdPopped + 1, `${L}: exactly one session after the raced close (got ${createdAfterRace}, wanted ${createdPopped + 1})`);
    assert.match(await ev(p, `window.__flv.created[window.__flv.created.length - 1]`), /900\.flv$/, `${L}: the one resumed session`);
    assert.strictEqual(await ev(p, `document.querySelector('.ov-pip-video').muted`), false, `${L}: Listen preserved on return`);
    assert.strictEqual(await ev(p, `document.getElementById('main').muted`), true, `${L}: main muted again under Listen`);
    assert.strictEqual(await ev(p, `document.querySelector('[data-act="listen"]').getAttribute('aria-pressed')`), 'true', `${L}: Listen still pressed`);
    assert.strictEqual(await ev(p, `document.activeElement === document.querySelector('.ov-pip')`), true, `${L}: focus back on the box after a BUTTON launch (next P works)`);

    // Removal race: pop out again, close the window and tear the PiPs down (the player re-inits / the viewer
    // leaves) before the check — no session may start for a box that is gone.
    await ev(p, `(() => { const el = document.querySelector('.ov-pip'); el.focus();
        el.dispatchEvent(new KeyboardEvent('keydown', { key: 'p', bubbles: true, cancelable: true })); })()`);
    await h.eventually(async () => assert.strictEqual(await ev(p, `window.__opens.length`), 2, 'second window opened'), { timeout: 9000, every: 50 });
    await ev(p, `window.__opens[1].win.closed = true; window.streamPip.detach()`);
    await ev(p, `new Promise((r) => setTimeout(r, 1500))`);
    assert.strictEqual(await ev(p, `window.__flv.created.length`), createdAfterRace, `${L}: no session started after removal`);
    assert.strictEqual(await ev(p, `!!document.querySelector('.ov-pip:not(.is-leaving)')`), false, `${L}: the box is gone`);
    await ev(p, `window.streamPip.attach({ id: 555, managed_stream_id: 111, pip_overlays: window.__pipPayload })`);

    // Blocked pop-up on a COMPACT box (200px: the container query hides the wait text): the note must show.
    await waitBox();
    await ev(p, `document.querySelector('.ov-pip').style.width = '200px'; window.__blockOpen = true;
        document.querySelector('[data-act="popout"]').click()`);
    await h.eventually(async () => assert.ok((await ev(p, `document.querySelector('.ov-pip-state-t')?.textContent || ''`)).includes('Pop-up blocked'), 'blocked note text'), { timeout: 9000, every: 50 });
    await ev(p, `window.__fireFlvError()`);
    assert.match(await ev(p, `document.querySelector('.ov-pip-state-t').textContent`), /Pop-up blocked/, `${L}: media errors cannot replace the note`);
    await h.eventually(async () => assert.ok(await ev(p, `(() => {
        const note = document.querySelector('.ov-pip-state-t');
        const {left, right, width} = note.getBoundingClientRect();
        return width > 0 && left >= 0 && right <= document.documentElement.clientWidth && getComputedStyle(note.parentNode).opacity > 0.5;
    })()`), `${L}: blocked note visible and entirely in the compact box`), { timeout: 1500, every: 30 });
    assert.strictEqual(await ev(p, `document.querySelector('.ov-pip').classList.contains('is-popped')`), false, `${L}: a blocked pop-out steps nothing aside`);
    await ev(p, `window.__blockOpen = false; document.querySelector('.ov-pip').style.width = ''`);

    // Native-API leave hands focus back when it fell to the body (simulated enter/leave, as the browser fires them).
    await ev(p, `(() => { const el = document.querySelector('.ov-pip'); el.focus();
        el.querySelector('.ov-pip-video').dispatchEvent(new Event('enterpictureinpicture'));
        if (document.activeElement === el) el.blur();
        el.querySelector('.ov-pip-video').dispatchEvent(new Event('leavepictureinpicture')); })()`);
    assert.strictEqual(await ev(p, `document.activeElement === document.querySelector('.ov-pip')`), true, `${L}: focus restored on native pop-out return`);

    // Legacy card (no username) without the native API: no button, P neither advertised nor swallowed.
    await ev(p, `window.streamPip.detach();
        window.streamPip.attach({ id: 555, managed_stream_id: 111, pip_overlays: [{ source_msid: 222, stream_id: 900, live: true, protocol: 'rtmp', title: 'OldCam', muted: true }] })`);
    await waitBox();
    assert.strictEqual(await ev(p, `!!document.querySelector('[data-act="popout"]')`), false, `${L}: no pop-out button on a legacy card`);
    assert.ok(!(await ev(p, `document.querySelector('.ov-pip').getAttribute('aria-label') || ''`)).includes('P pops'), `${L}: the box label does not advertise P`);
    assert.strictEqual(await ev(p, `(() => { const el = document.querySelector('.ov-pip'); el.focus();
        const e = new KeyboardEvent('keydown', { key: 'p', bubbles: true, cancelable: true });
        el.dispatchEvent(e); return e.defaultPrevented; })()`), false, `${L}: P is not swallowed on a legacy card`);
    assert.ok(await ev(p, `!!document.querySelector('[data-act="mute"]')`), `${L}: the other actions remain`);
    assert.deepStrictEqual((p.state.errors || []).filter((e) => e.source === 'exception'), [], `${L}: no uncaught page exceptions`);
}

(async () => {
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${server.address().port}/`;
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-pip-pop-'));
    let browser = null;
    try {
        browser = await h.launch({ tmpDir: tmp, args: localChromeArgs });
        assert.strictEqual(themes.length, 2, 'real Paper and Vibe tokens are present');
        for (const width of [1280, 390]) {
            for (const { id } of themes) {
                const context = await browser.newContext();
                const p = await h.openPage(browser, context, { width, height: 800 });
                try {
                    await gotoReady(p, base + '?theme=' + id, { timeout: 20000 });
                    const expected = id === 'paper' ? 'rgb(250, 248, 245)' : 'rgb(10, 15, 28)';
                    assert.equal(await ev(p, `getComputedStyle(document.body).backgroundColor`), expected);
                    const handoffs = await handoffChoices(p, width, id, base);
                    await audioFlow(width, id, base, context, browser, handoffs);
                    await gotoReady(p, base + '?theme=' + id, { timeout: 20000 });
                    await flow(p, width, id, base, context, browser);
                    console.log(`ok ${width}px ${id}`);
                } finally {
                    await p.close();
                    await context.dispose();
                }
            }
        }
        console.log('stream-pip-popout-chrome: native wording, fallback window preserves the chosen camera and its actual mute state, embed really loads (exact or unavailable), raced close restores exactly one, removal restores none, focus back after button and P launches, compact blocked note, legacy P untouched: passed at 1280 and 390 in Paper and Vibe');
    } finally {
        if (browser) await browser.close().catch(() => {});
        server.close();
        try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* */ }
    }
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
