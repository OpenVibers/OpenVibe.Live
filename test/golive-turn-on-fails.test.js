'use strict';

/**
 * Preview pressed before the camera is on, on a phone with no camera, a refused permission, or a camera that goes away
 * (plan card 14; the 12-12 new-account walk at 390 px: no camera, no microphone, and the button still said "Turning on
 * the camera…"). The page's own functions run here (broadcast-workspace.js, broadcast-devices.js) against the real shared
 * capture core (openvibe-shared ov-capture.js) with a synthetic browser:
 *   - a turn-on that fails gives the button back at once, and the card's fix box says why, for that failure;
 *   - two presses while the browser is still asking open the camera once and share the answer;
 *   - a camera that was allowed but does not open gives the button back too, and keeps its own words;
 *   - nothing reaches the server: no stream, no broadcast, no request of any kind; the screen is never asked for.
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const read = (f) => fs.readFileSync(path.join(__dirname, '..', f), 'utf8');
const WS = read('public/js/broadcast-workspace.js');
const DEV = read('public/js/broadcast-devices.js');
const CAPTURE = fs.readFileSync(require.resolve('openvibe-shared/ov-capture'), 'utf8');

/** One top-level function's source, by name. */
function extract(src, name) {
    const m = new RegExp(`(?:^|\\n)(?:async )?function ${name}\\(`).exec(src);
    if (!m) return '';
    let i = m.index + m[0].length;
    for (let parens = 1; parens; i++) { if (src[i] === '(') parens++; else if (src[i] === ')') parens--; }
    i = src.indexOf('{', i);
    for (let depth = 0; i < src.length; i++) {
        if (src[i] === '{') depth++;
        else if (src[i] === '}' && --depth === 0) return src.slice(m.index, i + 1);
    }
    throw new Error(`unbalanced ${name}`);
}

function fakeElement(id) {
    return {
        id, textContent: '', innerHTML: '', disabled: false, style: {}, dataset: {}, offsetParent: {},
        classList: { add() {}, remove() {}, toggle() {}, contains: () => false },
        scrollIntoView() {}, querySelector: () => null,
    };
}

/** A browser at 390 px with the camera answer given by gum(constraints). */
function page({ gum }) {
    const calls = { gum: [], display: 0, net: [], unknown: [], fixes: [], timers: [] };
    const navigator = {
        userAgent: 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Mobile Safari/537.36',
        maxTouchPoints: 5,
        mediaDevices: {
            getUserMedia: (c) => { calls.gum.push(c); return gum(c, calls.gum.length); },
            getDisplayMedia: () => { calls.display++; return Promise.reject(new Error('never asked')); },
            enumerateDevices: () => Promise.resolve([]),
        },
        sendBeacon: (...a) => { calls.net.push(['sendBeacon', ...a]); return true; },
    };
    const store = new Map();
    const ctx = vm.createContext({
        navigator, console: { log() {}, warn() {}, error() {} }, DOMException,
        localStorage: { getItem: (k) => (store.has(k) ? store.get(k) : null), setItem: (k, v) => store.set(k, String(v)), removeItem: (k) => store.delete(k) },
        setTimeout: (fn, ms) => { const t = setTimeout(fn, ms); t.unref(); return t; }, clearTimeout,
    });
    ctx.window = ctx;
    vm.runInContext(CAPTURE, ctx);

    const els = new Map();
    const el = (id) => { if (!els.has(id)) els.set(id, fakeElement(id)); return els.get(id); };
    const net = (name) => (...a) => { calls.net.push([name, ...a]); return Promise.resolve({}); };
    const fixtures = {
        window: {}, navigator, OVCapture: ctx.OVCapture, DOMException, Promise,
        document: { getElementById: el, querySelector: () => null, body: { classList: { add() {}, remove() {}, contains: () => false } }, hidden: false },
        _wsState: { selectedMs: { id: 7, browser_mode: 'camera', streaming_method: 'browser' }, profile: {} },
        broadcastState: { settings: {}, streams: new Map() },
        _glShowFix: (fix) => calls.fixes.push(fix),
        _glPreviewOff: () => false,
        _glTestOnPhone: () => true,
        _glPv: { stream: null, failed: '', key: '', starting: false, pending: false },
        _glT: { rec: null, chunks: [], timer: 0, left: 0, url: '', pending: false },
        _bcPermAsk: null, _glVP: null, _glTS: null,
        GL_SCREEN_INSTEAD: DEV.match(/const GL_SCREEN_INSTEAD = '([^']+)';/)[1],
        console: { log() {}, warn() {}, error() {} },
        localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
        // The page's timers are held: the 8 s fallback is not what gives the button back here.
        setTimeout: (fn, ms) => { calls.timers.push({ fn, ms }); return calls.timers.length; },
        clearTimeout() {},
        api: net('api'), fetch: net('fetch'), XMLHttpRequest: function XHR() { calls.net.push(['XMLHttpRequest']); },
        WebSocket: function WS() { calls.net.push(['WebSocket']); },
        toast() {},
    };
    // Anything else the page calls is a no-op, and is written down (no hidden go-live, no stream row).
    const scope = new Proxy(fixtures, {
        has: () => true,
        get: (t, k) => {
            if (k === Symbol.unscopables) return undefined;
            if (k in t) return t[k];
            if (k in globalThis) return globalThis[k];
            return (...a) => { calls.unknown.push(String(k)); return undefined; };
        },
        set: (t, k, v) => { t[k] = v; return true; },
    });
    const names = ['requestMediaPermissions', '_bcAskMediaPermissions', '_glTestLabel', '_glTurnOnThen', '_glPreviewOpen', '_glTestPrivately', '_glPreviewStart'];
    const src = [DEV, DEV, WS, WS, WS, WS, WS].map((s, i) => extract(s, names[i])).filter(Boolean).join('\n');
    const have = names.filter((n) => new RegExp(`function ${n}\\(`).test(src));
    // eslint-disable-next-line no-new-func
    const fns = new Function('scope', `with (scope) { ${src}\n return { ${have.join(', ')} }; }`)(scope);
    const label = () => el('gl-test-label').textContent;
    const settle = async () => { for (let i = 0; i < 30; i++) await new Promise((r) => setImmediate(r)); };
    return { fns, fx: fixtures, calls, el, label, settle };
}

const refuse = (name) => () => Promise.reject(new DOMException(name, name));
const track = (kind) => ({ kind, readyState: 'live', enabled: true, stop() { this.readyState = 'ended'; }, getSettings: () => ({}), getCapabilities: () => ({}), addEventListener() {}, removeEventListener() {} });
const camera = () => Promise.resolve(((tracks) => ({ getTracks: () => tracks, getVideoTracks: () => tracks.filter((t) => t.kind === 'video'), getAudioTracks: () => tracks.filter((t) => t.kind === 'audio'), addEventListener() {}, removeEventListener() {} }))([track('video'), track('audio')]));

function nothingSent(p, what) {
    assert.deepStrictEqual(p.calls.net, [], `${what}: no request of any kind (no stream, no broadcast)`);
    assert.strictEqual(p.calls.display, 0, `${what}: the screen is never asked for`);
    const live = p.calls.unknown.filter((n) => /live|broadcast|stream|publish|socket|wire|transport|producer/i.test(n));
    assert.deepStrictEqual(live, [], `${what}: nothing that goes live is called`);
}

let failed = 0;
async function check(name, fn) {
    try { await fn(); console.log(`  ok  ${name}`); }
    catch (e) { failed++; console.error(`FAIL  ${name}\n      ${(e && e.stack) || e}`); }
}

(async () => {
    for (const [why, error, words] of [
        ['no camera and no microphone', 'NotFoundError', /^No camera and microphone found .*Use a screen or an app instead/],
        ['the browser said no', 'NotAllowedError', /said no/i],
    ]) {
        await check(`${why}: Preview gives its button back at once, and the card says why`, async () => {
            const p = page({ gum: refuse(error) });
            p.fns._glPreviewOpen();
            assert.strictEqual(p.label(), 'Turning on the camera…', 'the press says what it does');
            await p.settle();
            assert.strictEqual(p.label(), 'Preview', 'the button comes back as soon as the turn-on failed, not 8 s later');
            assert.strictEqual(p.fx._glT.pending, false, 'nothing waits for a camera that will not come');
            assert.ok(!p.calls.timers.some((t) => t.ms === 8000), 'no fallback timer is needed');
            assert.strictEqual(p.calls.fixes.length, 2, 'the fix box is cleared, then filled');
            const fix = p.calls.fixes[1];
            assert.ok(fix && words.test(`${fix.title} ${(fix.steps || []).join(' ')}`), `the fix box names this failure (${fix && fix.title})`);
            if (error === 'NotAllowedError') assert.strictEqual(p.calls.gum.length, 1, 'a refusal is asked once');
            assert.match(p.el('bc-perm-btn').innerHTML, /Try again/, 'the Turn on button offers Try again');
            nothingSent(p, why);
        });
    }

    await check('the old recorded test pressed with no camera gives its button back too', async () => {
        const p = page({ gum: refuse('NotFoundError') });
        p.fns._glTestPrivately();
        assert.strictEqual(p.label(), 'Turning on the camera…');
        await p.settle();
        assert.strictEqual(p.label(), 'Preview');
        assert.strictEqual(p.fx._glT.pending, false);
        nothingSent(p, 'the recorded test');
    });

    await check('two presses while the browser asks open the camera once and share the answer', async () => {
        let hold;
        const p = page({ gum: (c, n) => (n === 1 ? new Promise((resolve, reject) => { hold = reject; }) : Promise.reject(new DOMException('none', 'NotFoundError'))) });
        p.fns._glPreviewOpen();
        await p.settle();
        const second = p.fns.requestMediaPermissions();   // Turn on camera, pressed while Preview's ask is open
        await p.settle();
        assert.strictEqual(p.calls.gum.length, 1, 'one camera ask at a time');
        hold(new DOMException('none', 'NotFoundError'));
        assert.strictEqual(await second, false, 'the second press gets the same answer');
        await p.settle();
        assert.strictEqual(p.label(), 'Preview');
        assert.strictEqual(p.calls.fixes.filter(Boolean).length, 1, 'one fix box, not two');
        const third = p.fns.requestMediaPermissions();
        await third;
        assert.ok(p.calls.gum.length > 1, 'a press after the answer asks again');
        nothingSent(p, 'two presses');
    });

    await check('a camera that turned on, then would not open for the preview, gives the button back and keeps its words', async () => {
        let on = true;
        const p = page({ gum: () => (on ? camera() : Promise.reject(new DOMException('busy', 'NotReadableError'))) });
        p.fns._glPreviewOpen();
        await p.settle();
        assert.strictEqual(p.label(), 'Turning on the camera…', 'allowed: waiting for the preview to have the picture');
        assert.ok(p.calls.timers.some((t) => t.ms === 8000), 'with an 8 s fallback');
        on = false;
        p.el('bc-perm-btn').offsetParent = null;   // allowed: the Turn on button is gone
        await p.fns._glPreviewStart('camera|default|default|720');
        assert.strictEqual(p.label(), 'Preview', 'the preview failed: the button comes back now');
        assert.strictEqual(p.fx._glT.pending, false);
        const said = p.el('gl-pv-note').textContent;
        assert.match(said, /Another app is using the camera/);
        p.fns._glPreviewOpen();
        assert.strictEqual(p.el('gl-pv-note').textContent, said, 'pressing again keeps the real reason, not "Allow … below"');
        p.calls.timers.filter((t) => t.ms === 8000).forEach((t) => t.fn());
        assert.strictEqual(p.label(), 'Preview', 'the old fallback timer changes nothing');
        nothingSent(p, 'a camera that went away');
    });

    await check('a camera that turns on answers true and the preview opens from it', async () => {
        const p = page({ gum: camera });
        assert.strictEqual(await p.fns.requestMediaPermissions(), true);
        assert.strictEqual(p.calls.fixes.filter(Boolean).length, 0, 'no fix box');
        nothingSent(p, 'a working camera');
    });

    if (failed) { console.error(`golive-turn-on-fails: ${failed} failed`); process.exit(1); }
    console.log('golive-turn-on-fails: all passed');
})();
