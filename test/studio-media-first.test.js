'use strict';
/**
 * Going live from a browser opens the camera or the screen first, checks that it really gives something, and only then
 * makes the stream (12-17, the X8 audit: 15 streams in a week were rows with no media at all, one of them live for
 * 1 m 48 s while viewers waited for a broadcaster who never came).
 *
 *   node --import ./test/helpers/pg-preload.mjs test/studio-media-first.test.js
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const root = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');
const bc = read('public/js/broadcast.js');
const state = read('public/js/broadcast-state.js');
const devices = read('public/js/broadcast-devices.js');
const workspace = read('public/js/broadcast-workspace.js');

/** The source of a top-level function declaration, braces matched (after its parameter list). */
function extract(src, name) {
    const m = new RegExp(`(?:async )?function ${name}\\(`).exec(src);
    assert.ok(m, `${name}() must exist`);
    let i = m.index + m[0].length;
    for (let parens = 1; parens; i++) { if (src[i] === '(') parens++; else if (src[i] === ')') parens--; }
    i = src.indexOf('{', i);
    let depth = 0;
    for (; i < src.length; i++) {
        if (src[i] === '{') depth++;
        else if (src[i] === '}' && --depth === 0) return src.slice(m.index, i + 1);
    }
    throw new Error(`unbalanced ${name}`);
}

/** Run page functions with the fixtures as their scope; anything else the page has is a no-op. */
function run(src, names, fixtures) {
    const scope = new Proxy(fixtures, {
        has: () => true,
        get: (t, k) => {
            if (k === Symbol.unscopables) return undefined;
            if (k in t) return t[k];
            if (k in globalThis) return globalThis[k];
            return () => {};
        },
        set: (t, k, v) => { t[k] = v; return true; },
    });
    // eslint-disable-next-line no-new-func
    return new Function('scope', `with (scope) { ${src}\n return { ${names.join(', ')} }; }`)(scope);
}

/** Just enough of the page for the fix box and the ready card. */
function fakeElement(tag = 'div') {
    const kids = [];
    const el = {
        tagName: String(tag).toUpperCase(), className: '', textContent: '', hidden: false, type: '', value: '',
        style: {}, children: kids, attrs: {}, parent: null, on: {},
        append(...n) { for (const c of n) { if (c && typeof c === 'object') c.parent = el; kids.push(c); } },
        prepend(...n) { for (const c of [...n].reverse()) { if (c && typeof c === 'object') c.parent = el; kids.unshift(c); } },
        replaceChildren(...n) { kids.length = 0; el.append(...n); },
        addEventListener(type, fn) { el.on[type] = fn; },
        click() { if (el.on.click) el.on.click(); },
        setAttribute(k, v) { el.attrs[k] = v; },
        removeAttribute(k) { delete el.attrs[k]; },
        querySelector(sel) {
            const cls = sel.replace(/^\./, '');
            return kids.find((k) => k && typeof k.className === 'string' && k.className.split(' ').includes(cls)) || null;
        },
        querySelectorAll() { return []; },
        remove() { const p = el.parent; if (!p) return; const i = p.children.indexOf(el); if (i >= 0) p.children.splice(i, 1); el.parent = null; },
        after() {}, focus() {}, scrollIntoView() {}, play() { return Promise.resolve(); },
    };
    return el;
}

/** Every track a scenario opened, to check that nothing is left running. */
const opened = [];
function track(kind, { frames = null, framesAfterMs = null, decodedFrames = frames, ended = false, muted = false, deviceId = null } = {}) {
    const t0 = Date.now();
    const t = {
        kind, readyState: ended ? 'ended' : 'live', muted, enabled: true, stopped: 0,
        get stats() { return frames == null ? undefined : { totalFrames: framesAfterMs != null && Date.now() - t0 < framesAfterMs ? 0 : frames }; },
        hasDecodedFrame: () => decodedFrames > 0 && (framesAfterMs == null || Date.now() - t0 >= framesAfterMs),
        getSettings: () => ({ deviceId }),
        stop() { t.stopped++; t.readyState = 'ended'; },
        addEventListener() {}, removeEventListener() {},
    };
    opened.push(t);
    return t;
}
class FakeStream {
    constructor(tracks = []) { this.tracks = [...tracks]; }
    getTracks() { return this.tracks; }
    getVideoTracks() { return this.tracks.filter((t) => t.kind === 'video'); }
    getAudioTracks() { return this.tracks.filter((t) => t.kind === 'audio'); }
    addTrack(t) { this.tracks.push(t); }
}
function fakeProbe() {
    const v = fakeElement('video');
    const decoded = () => v.srcObject?.getVideoTracks()[0]?.hasDecodedFrame();
    Object.defineProperties(v, {
        // Metadata (including dimensions) can be ready well before the first picture.
        readyState: { get: () => decoded() ? 2 : 1 },
        videoWidth: { get: () => 640 },
        videoHeight: { get: () => 480 },
    });
    v.pause = () => {};
    return v;
}
function fakeCanvas() {
    const ctx = new Proxy({}, { get: (t, k) => (k in t ? t[k] : () => {}), set: (t, k, v) => { t[k] = v; return true; } });
    return { width: 0, height: 0, getContext: () => ctx, captureStream: () => new FakeStream([track('video', { frames: 1 })]) };
}

// The browser's own words for its refusals: the shared capture core, run as the page runs it.
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36';
const coreCtx = vm.createContext({ navigator: { userAgent: UA, maxTouchPoints: 0 }, console });
coreCtx.window = coreCtx;
vm.runInContext(fs.readFileSync(require.resolve('openvibe-shared/ov-capture'), 'utf8'), coreCtx);
const OVCapture = coreCtx.OVCapture;

// The studio: the page's own functions, with the browser and the server around them.
const SRC = [
    devices.match(/const GL_SCREEN_INSTEAD = '[^']+';/)[0],
    extract(state, 'createStreamState'),
    extract(bc, '_goLiveMark'), extract(bc, '_goLiveDiag'), extract(bc, '_goLiveErrorWords'),
    extract(bc, '_cameraAnswerIsFinal'), extract(bc, '_cameraAnswerIsBusy'), extract(bc, '_bcSoundWishes'), extract(bc, 'buildAudioConstraints'),
    extract(bc, 'captureMediaInto'), extract(bc, 'captureScreenCameraOverlay'),
    extract(bc, '_bcProbeHasFrame'), extract(bc, '_bcCloseFrameProbe'), extract(bc, '_bcOpenFrameProbe'),
    extract(bc, '_bcTrackHasFrames'), extract(bc, '_bcMediaVerdict'), extract(bc, '_bcVerdictAccepted'),
    extract(bc, '_releaseCapture'), extract(bc, '_goLiveCaptureMode'), extract(bc, '_goLiveAgain'), extract(bc, '_goLiveMediaProblem'),
    extract(bc, '_takeGoLiveHandoff'), extract(bc, '_bcLightOf'),
    extract(devices, '_glMarkPreflight'), extract(devices, '_glShowFix'),
    extract(bc, 'createNewStream'),
].join('\n');
const NAMES = ['createNewStream', 'captureMediaInto', '_goLiveMediaProblem', '_goLiveCaptureMode', '_cameraAnswerIsFinal', '_cameraAnswerIsBusy', '_glShowFix', '_glMarkPreflight', 'createStreamState'];

const err = (name, message = name) => Object.assign(new Error(message), { name });
const refuse = (name, message) => () => Promise.reject(err(name, message));
const cam = (opts) => new FakeStream([track('video', opts)]);
const mic = (opts) => new FakeStream([track('audio', opts)]);
const both = (v, a) => new FakeStream([track('video', v), track('audio', a)]);
const black = () => ({ mean: 2, p90: 4, p95: 5, p99: 7 });
const soundOnlyGum = (c) => (c.video ? Promise.reject(err('NotReadableError', 'Could not start video source')) : Promise.resolve(mic()));
const defaultGum = (c) => Promise.resolve(c.video ? (c.audio ? both({ frames: 30 }, {}) : cam({ frames: 30 })) : mic());

function studio({ mode = 'camera', gum = defaultGum, display = () => Promise.resolve(cam({ frames: 30 })), luma = () => ({ mean: 90, p90: 200, p95: 230 }), phone = false, ensureMixer = () => {} } = {}) {
    opened.length = 0;
    const calls = { probes: [], api: [], posts: [], gum: [], display: [], toasts: [], fetches: [], wired: [], again: [], order: [], previewControl: [], otherWays: 0 };
    const els = {
        'bc-title': Object.assign(fakeElement('input'), { value: 'Boxing night' }),
        'bc-description': Object.assign(fakeElement('input'), { value: '' }),
        'bc-create-camera': Object.assign(fakeElement('select'), { value: 'default' }),
        'bc-create-audio': Object.assign(fakeElement('select'), { value: 'default' }),
        'bc-perm-request': Object.assign(fakeElement('div'), { style: { display: 'none' } }),
        'gl-golive-fix': fakeElement('div'),
        'gl-fix': fakeElement('div'),
        'bc-video-preview': fakeElement('video'),
        'bc-video-placeholder': fakeElement('div'),
    };
    const pre = fakeElement('div');
    const fx = {
        _bcPressedFor: new Set(),
        document: {
            getElementById: (id) => els[id] || null,
            createElement(tag) {
                if (tag === 'canvas') return fakeCanvas();
                if (tag !== 'video') return fakeElement(tag);
                const probe = fakeProbe();
                calls.probes.push(probe);
                return probe;
            },
            createTextNode: (text) => ({ nodeType: 3, textContent: String(text) }),
            querySelectorAll: (sel) => (sel === '.bc-preflight' ? [pre] : []),
            visibilityState: 'visible',
            body: fakeElement('body'),
        },
        window: { OVCapture, _goLiveStartedAt: 1 },
        OVCapture,
        navigator: {
            userAgent: UA, maxTouchPoints: 0,
            mediaDevices: phone ? { getUserMedia() {} } : { getUserMedia() {}, getDisplayMedia: (c) => { calls.display.push(c); calls.order.push('display'); return display(c); } },
        },
        localStorage: { getItem: () => null, setItem() {} },
        fetch: (url, init) => { calls.fetches.push({ url, body: init && init.body ? JSON.parse(init.body) : null }); return Promise.resolve({ ok: true }); },
        api: (url, init = {}) => {
            calls.api.push({ url, method: init.method || 'GET' });
            if (url === '/streams' && init.method === 'POST') { calls.posts.push(init.body); calls.order.push('post'); return Promise.resolve({ stream: { id: 77, managed_stream_id: null } }); }
            return Promise.resolve({});
        },
        toast: (msg, kind) => calls.toasts.push([kind || 'info', msg]),
        broadcastState: {
            selectedMethod: 'webrtc', selectedWebRTCSub: 'browser', selectedBrowserSource: mode === 'screen' ? 'screen' : 'camera',
            settings: { screenShare: mode === 'screen', micOnly: mode === 'mic_only', cameraOnly: mode === 'camera_only' },
            streams: new Map(), activeStreamId: null,
        },
        getStreamState: (id) => fx.broadcastState.streams.get(id),
        _getUserMediaWithTimeout: (c) => { calls.gum.push(c); calls.order.push('gum'); return gum(c); },
        _bcVideoLuma: luma,
        // The page's own timers at a tenth of real scale: the picture verdict polls every 80ms
        // against a 3s timeout, and every no-frames camera in the checks burns that whole timeout
        // in real time. Scaled uniformly, ordering and margins (a track that frames at 150ms still
        // beats the scaled 300ms timeout) are preserved; only the wall time goes.
        setTimeout: (fn, ms, ...args) => setTimeout(fn, Math.max(1, Math.round((Number(ms) || 0) / 10)), ...args),
        setInterval: (fn, ms, ...args) => setInterval(fn, Math.max(1, Math.round((Number(ms) || 0) / 10)), ...args),
        clearTimeout,
        clearInterval,
        MediaStream: FakeStream,
        Path2D: class { constructor() {} },
        console: { warn() {}, error() {}, log() {} },
        saveBroadcastSettings() {}, _syncCameraSelectionUI() {}, _syncAudioSelectionUI() {}, requestMediaPermissions: async () => {},
        _ensureAudioMixer: ensureMixer, _mixSetSource() {}, _mixOutputTrack: () => null, _teardownAudioMixer() {}, _cleanupComposite() {}, _warnDeviceMismatch() {},
        _buildDisplayMediaConstraints: () => ({}), getBroadcastResolution: () => '720', getBroadcastFrameRate: () => 30, BROADCAST_RES_SIZES: { 720: { w: 1280, h: 720 } },
        // The wiring itself is the studio's own business (its helpers are no-ops here); when it happens is this test's.
        wireMediaCapture: (id) => { calls.wired.push({ id, posts: calls.posts.length }); calls.order.push('wire'); },
        goLiveFromWorkspace: (accept) => { calls.again.push(accept); return Promise.resolve(); },
        _glPreviewControl: (kind) => calls.previewControl.push(kind),
        _glOtherWays: () => { calls.otherWays++; },
        buildBroadcastTabs: async () => {},
    };
    const fns = run(SRC, NAMES, fx);
    return { ...fns, fx, calls, els, pre };
}

function fixBox(el) {
    return {
        hidden: el.hidden,
        title: el.children[0] ? el.children[0].children.map((c) => c.textContent || '').join('') : '',
        steps: el.children[1] ? el.children[1].children.map((c) => c.textContent) : [],
        actions: el.children[2] ? el.children[2].children.map((c) => c.textContent) : [],
        press(label) {
            const b = (el.children[2] ? el.children[2].children : []).find((c) => c.textContent === label);
            assert.ok(b, `a button \"${label}\"`);
            b.click();
        },
    };
}

let failed = 0;
async function check(name, fn) {
    try { await fn(); console.log(`  ok  ${name}`); }
    catch (e) { failed++; console.error(`FAIL  ${name}\n      ${(e && e.stack) || e}`); }
}

(async () => {
    await check('no stream is made when the camera or the screen gives nothing', async () => {
        const scenarios = [
            { name: 'the browser refused', gum: refuse('NotAllowedError', 'Permission denied'), title: 'Your browser said no to the camera and microphone', diag: { error_name: 'NotAllowedError' } },
            { name: 'the browser never answered', gum: refuse('TimeoutError', 'Camera/mic request timed out'), title: `Your browser didn't answer`, diag: { error_name: 'TimeoutError' } },
            { name: 'the camera is busy and so is the microphone', gum: refuse('NotReadableError', 'Could not start video source'), title: 'Another app is using your camera', diag: { error_name: 'NotReadableError', causes: 3 } },
            { name: 'the camera is busy, the microphone works', gum: soundOnlyGum, title: 'Your camera did not start, but your microphone is on', diag: { error_name: 'Media', error_message: 'sound-only' } },
            { name: 'the camera sends no frame', gum: () => Promise.resolve(both({ frames: 0 }, {})), title: 'Your camera is not sending a picture', diag: { error_name: 'Media', error_message: 'no-frames' } },
            { name: 'the camera ended at once', gum: () => Promise.resolve(both({ ended: true }, {})), title: 'Your camera stopped before the stream started', diag: { error_name: 'Media', error_message: 'ended' } },
            { name: 'the camera shows only black', gum: () => Promise.resolve(both({ frames: 30 }, {})), luma: black, title: 'Your camera shows only black', diag: { error_name: 'Media', error_message: 'black' } },
            { name: 'there is no track at all', gum: () => Promise.resolve(new FakeStream([])), title: 'Your camera and microphone did not start', diag: { error_name: 'Media', error_message: 'nothing' } },
            { name: 'the browser refused the screen', mode: 'screen', display: refuse('NotAllowedError', 'Permission denied'), title: 'Screen sharing was stopped', diag: { error_name: 'NotAllowedError' } },
            { name: 'the screen sends no frame', mode: 'screen', display: () => Promise.resolve(cam({ frames: 0 })), title: 'The screen you picked is not sending a picture', diag: { error_name: 'Media', error_message: 'no-frames' } },
            { name: 'the screen share was stopped', mode: 'screen', display: () => Promise.resolve(cam({ ended: true })), title: 'Screen sharing stopped before the stream started', diag: { error_name: 'Media', error_message: 'ended' } },
        ];
        for (const sc of scenarios) {
            const s = studio(sc);
            await s.createNewStream();
            const box = fixBox(s.els['gl-golive-fix']);
            assert.strictEqual(s.calls.posts.length, 0, `${sc.name}: no stream is made`);
            assert.ok(s.calls.api.every((c) => c.method !== 'POST'), `${sc.name}: nothing is sent to /streams`);
            assert.strictEqual(s.calls.wired.length, 0, `${sc.name}: nothing is wired to a stream`);
            assert.strictEqual(s.fx.broadcastState.streams.size, 0, `${sc.name}: no stream state is left behind`);
            assert.strictEqual(box.hidden, false, `${sc.name}: the fix box is shown`);
            assert.strictEqual(box.title, sc.title, `${sc.name}: what the fix box says`);
            assert.ok(box.steps.length >= 1, `${sc.name}: the fix box has steps`);
            const report = s.calls.fetches.filter((f) => f.url === '/api/streams/diag-log').map((f) => f.body).pop();
            assert.ok(report && report.stream_id === null, `${sc.name}: it is reported, with no stream`);
            assert.strictEqual(report.error_name, sc.diag.error_name, `${sc.name}: what was reported`);
            if (sc.diag.error_message) assert.strictEqual(report.error_message, sc.diag.error_message, `${sc.name}: which verdict`);
            if (sc.diag.causes) assert.strictEqual(report.causes.length, sc.diag.causes, `${sc.name}: every answer the browser gave`);
            assert.ok(opened.every((t) => t.stopped > 0), `${sc.name}: every track it opened is let go`);
        }
    });

    await check('the fix box says what happened and what can be pressed', async () => {
        const CAMERA = ['Try again', 'Pick another camera', 'Use a screen or an app instead'];
        const USUAL = 'Press Try again above, or use a screen or an app instead.';
        const offers = [
            { name: 'refused', sc: { gum: refuse('NotAllowedError', 'Permission denied') }, actions: CAMERA, tail: USUAL },
            { name: 'sound only', sc: { gum: soundOnlyGum }, actions: ['Try again', 'Pick another camera', 'Go live with sound only', 'Use a screen or an app instead'], tail: 'Press Try again above, or go live with sound only.' },
            { name: 'no frames, microphone live', sc: { gum: () => Promise.resolve(both({ frames: 0 }, {})) }, actions: ['Try again', 'Pick another camera', 'Go live with sound only', 'Use a screen or an app instead'], tail: 'Press Try again above, go live with sound only, or use a screen or an app instead.' },
            { name: 'no frames, microphone dead', sc: { gum: () => Promise.resolve(both({ frames: 0 }, { ended: true })) }, actions: CAMERA, tail: USUAL },
            { name: 'black', sc: { gum: () => Promise.resolve(both({ frames: 30 }, {})), luma: black }, actions: ['Check again', 'Pick another camera', 'Go live anyway'], tail: 'Press Check again above, or go live anyway if a black picture is what you want.' },
            { name: 'camera only, nothing', sc: { mode: 'camera_only', gum: () => Promise.resolve(new FakeStream([])) }, actions: CAMERA, title: 'Your camera did not start', tail: USUAL },
            { name: 'microphone only, no sound', sc: { mode: 'mic_only', gum: () => Promise.resolve(mic({ ended: true })) }, actions: ['Try again', 'Use a screen or an app instead'], title: 'Your microphone did not start', tail: USUAL },
            { name: 'microphone only, refused', sc: { mode: 'mic_only', gum: refuse('NotAllowedError', 'Permission denied') }, actions: ['Try again', 'Use a screen or an app instead'], title: 'Your browser said no to the microphone', tail: USUAL },
            { name: 'screen, no frames', sc: { mode: 'screen', display: () => Promise.resolve(cam({ frames: 0 })) }, actions: ['Pick a screen or window again'], tail: 'Press Go Live again to pick another window.' },
            { name: 'screen, stopped', sc: { mode: 'screen', display: () => Promise.resolve(cam({ ended: true })) }, actions: ['Pick a screen or window again'], tail: 'Press Go Live again to pick a screen or window.' },
        ];
        for (const o of offers) {
            const s = studio(o.sc);
            await s.createNewStream();
            const box = fixBox(s.els['gl-golive-fix']);
            assert.deepStrictEqual(box.actions, o.actions, `${o.name}: what can be pressed`);
            if (o.title) assert.strictEqual(box.title, o.title, `${o.name}: what it says`);
            const line = s.pre.children[0];
            assert.ok(line && line.className === 'bc-preflight-blocked' && line.textContent.startsWith('Nothing is ready to send yet: '), `${o.name}: the ready card says nothing is ready`);
            assert.ok(line.textContent.endsWith(o.tail), `${o.name}: and how that line ends (${line.textContent})`);
            assert.strictEqual(s.pre.attrs['data-blocked'], '', `${o.name}: the ready card is marked blocked`);
            assert.strictEqual(s.calls.posts.length, 0, `${o.name}: no stream`);
        }
    });

    await check('pressing what the fix box offers does it', async () => {
        const s = studio({ gum: soundOnlyGum });
        await s.createNewStream();
        fixBox(s.els['gl-golive-fix']).press('Go live with sound only');
        assert.deepStrictEqual(s.calls.again, ['sound-only'], 'it goes live with sound only');
        assert.strictEqual(s.els['gl-golive-fix'].hidden, true, 'and the box goes away');

        const b = studio({ gum: () => Promise.resolve(both({ frames: 30 }, {})), luma: black });
        await b.createNewStream();
        fixBox(b.els['gl-golive-fix']).press('Go live anyway');
        assert.deepStrictEqual(b.calls.again, ['no-picture'], 'a black camera goes live anyway');

        const u = studio({ gum: refuse('NotAllowedError', 'Permission denied') });
        await u.createNewStream();
        fixBox(u.els['gl-golive-fix']).press('Try again');
        assert.deepStrictEqual(u.calls.again, [undefined], 'Try again tries again, with nothing carried over');
        await u.createNewStream();
        fixBox(u.els['gl-golive-fix']).press('Pick another camera');
        assert.deepStrictEqual(u.calls.previewControl, ['lens'], 'Pick another camera opens the camera list');
        await u.createNewStream();
        fixBox(u.els['gl-golive-fix']).press('Use a screen or an app instead');
        assert.strictEqual(u.calls.otherWays, 1, 'and the other ways open');
    });

    await check('a final answer is asked once; a busy camera is asked for the picture and the sound on their own', async () => {
        const both_ = [true, true], video = [true, false], audio = [false, true];
        for (const name of ['NotAllowedError', 'SecurityError', 'NotSupportedError', 'TimeoutError']) {
            const s = studio({ gum: refuse(name, 'no') });
            await s.createNewStream();
            assert.strictEqual(s.calls.gum.length, 1, `${name}: the browser is asked once`);
            assert.strictEqual(s.calls.posts.length, 0, `${name}: and no stream is made`);
        }
        for (const name of ['NotReadableError', 'TrackStartError', 'AbortError']) {
            const s = studio({ gum: refuse(name, 'Could not start video source') });
            await s.createNewStream();
            assert.deepStrictEqual(s.calls.gum.map((c) => [!!c.video, !!c.audio]), [both_, video, audio], `${name}: the picture and the sound are asked for on their own, not three more times together`);
            const report = s.calls.fetches.map((f) => f.body).pop();
            assert.deepStrictEqual(report.causes, [`${name}: Could not start video source`, `${name}: Could not start video source`, `${name}: Could not start video source`], `${name}: every answer is reported`);
        }
        const full = studio({ gum: refuse('OverconstrainedError', 'no') });
        full.els['bc-create-camera'].value = 'cam-1';
        await full.createNewStream();
        assert.deepStrictEqual(full.calls.gum.map((c) => [!!c.video, !!c.audio]), [both_, both_, both_, both_, video, audio], 'anything else is still asked four ways together, then on their own');
        assert.strictEqual(full.calls.gum[0].video.deviceId.exact, 'cam-1', 'first the chosen camera');
        assert.strictEqual(full.calls.gum[1].video.deviceId, 'cam-1', 'then the chosen camera, asked for softly');
        assert.strictEqual(full.calls.gum[2].video.facingMode, 'user', 'then the front camera');
        assert.strictEqual(full.calls.gum[3].video, true, 'then anything');
        let n = 0;
        const busyLater = studio({ gum: () => Promise.reject(err(n++ === 0 ? 'OverconstrainedError' : 'NotReadableError', 'busy')) });
        busyLater.els['bc-create-camera'].value = 'cam-1';
        await busyLater.createNewStream();
        assert.deepStrictEqual(busyLater.calls.gum.map((c) => [!!c.video, !!c.audio]), [both_, both_, video, audio], 'a camera that turns busy on the second ask goes straight to the picture and the sound');

        // The prompt can come on a later ask (the first ones only found that the chosen camera is gone): a final answer
        // stops the chain there too.
        for (const [overconstrained, asks] of [[1, 2], [2, 3], [3, 4]]) {
            let asked = 0;
            const late = studio({ gum: () => Promise.reject(err(asked++ < overconstrained ? 'OverconstrainedError' : 'NotAllowedError', 'no')) });
            late.els['bc-create-camera'].value = 'cam-1';
            await late.createNewStream();
            assert.strictEqual(late.calls.gum.length, asks, `a refusal on ask ${asks} stops the chain there`);
            assert.strictEqual(late.calls.posts.length, 0, 'and no stream is made');
        }
    });

    await check('the streamer can choose sound only or accept a confirmed black picture', async () => {
        const s = studio({ gum: soundOnlyGum });
        await s.createNewStream('sound-only');
        assert.strictEqual(s.calls.posts.length, 1, 'sound only: the stream is made');
        assert.deepStrictEqual(s.calls.gum.map((c) => [!!c.video, !!c.audio]), [[false, true]], 'sound only: only the microphone is asked for');
        const ss = s.fx.broadcastState.streams.get(77);
        assert.ok(ss && ss._soundOnly === true, 'sound only: the choice stays with the stream');
        assert.strictEqual(ss.localStream.getAudioTracks().length, 1, 'sound only: it has sound');
        assert.strictEqual(s.els['gl-golive-fix'].hidden, true, 'sound only: the fix box is gone');

        const b = studio({ gum: () => Promise.resolve(both({ frames: 30 }, {})), luma: black });
        await b.createNewStream('no-picture');
        assert.strictEqual(b.calls.posts.length, 1, 'a black camera goes live when the streamer says so');
        const f = studio({ gum: () => Promise.resolve(both({ frames: 0 }, {})) });
        await f.createNewStream('no-picture');
        assert.strictEqual(f.calls.posts.length, 0, 'a camera that sends nothing cannot create a live row even with the black-camera override');
        const screen = studio({ mode: 'screen', display: () => Promise.resolve(cam({ frames: null })) });
        await screen.createNewStream('no-picture');
        assert.strictEqual(screen.calls.posts.length, 0, 'a screen share that sends nothing cannot create a live row either');
        const so = studio({ gum: soundOnlyGum });
        await so.createNewStream('no-picture');
        assert.strictEqual(so.calls.posts.length, 0, 'going live anyway is about the picture, not a camera that did not start');
        const e = studio({ gum: () => Promise.resolve(both({ ended: true }, {})) });
        await e.createNewStream('no-picture');
        assert.strictEqual(e.calls.posts.length, 0, 'nor a camera that stopped');
    });

    await check('the camera opens first, then the stream is made, then it is wired', async () => {
        const s = studio();
        await s.createNewStream();
        assert.strictEqual(s.calls.posts.length, 1, 'one stream');
        assert.strictEqual(s.calls.posts[0].title, 'Boxing night');
        assert.strictEqual(s.calls.posts[0].protocol, 'webrtc');
        assert.deepStrictEqual(s.calls.order, ['gum', 'post', 'wire'], 'the camera is opened, then the stream is made, then it is wired');
        assert.deepStrictEqual(s.calls.wired, [{ id: 77, posts: 1 }]);
        const ss = s.fx.broadcastState.streams.get(77);
        assert.strictEqual(s.fx.broadcastState.activeStreamId, 77);
        assert.ok(ss && ss.localStream && ss.localStream.getVideoTracks().length === 1 && ss.localStream.getAudioTracks().length === 1, 'the camera and microphone it opened are the stream');
        assert.ok(opened.every((t) => t.stopped === 0), 'nothing is let go');
        assert.strictEqual(s.els['gl-golive-fix'].hidden, true, 'an old warning is cleared');
        assert.strictEqual(s.pre.children.length, 0, 'and the ready line with it');
        assert.strictEqual(s.pre.attrs['data-blocked'], undefined);
        const ok = s.calls.fetches.map((f) => f.body).filter((b) => b && b.kind === 'ok').pop();
        assert.ok(ok && ok.stream_id === 77, 'the go-live is reported');
    });

    await check('camera and screen require a decoded picture, not track state or metadata', async () => {
        const late = studio({ gum: () => Promise.resolve(both({ frames: null, decodedFrames: 1, framesAfterMs: 150 }, {})) });
        const starting = late.createNewStream();
        await new Promise(resolve => setTimeout(resolve, 40));
        assert.strictEqual(late.calls.posts.length, 0, 'no row while the camera only has metadata');
        await starting;
        assert.strictEqual(late.calls.posts.length, 1, 'the first decoded camera picture allows go-live without track statistics');
        assert.ok(late.calls.probes.every(p => !p.srcObject && !p.parent), 'success detaches the probe, not the capture track');

        const noCount = studio({ gum: () => Promise.resolve(both({ frames: null }, {})), luma: () => { throw new Error('no frame to read'); } });
        await noCount.createNewStream();
        assert.strictEqual(noCount.calls.posts.length, 0, 'a live, unmuted camera with metadata but no picture is refused');
        assert.strictEqual(fixBox(noCount.els['gl-golive-fix']).title, 'Your camera is not sending a picture');
        assert.ok(opened.every(t => t.stopped > 0), 'failure releases the camera and microphone');
        assert.ok(noCount.calls.probes.every(p => !p.srcObject && !p.parent), 'failure also detaches the probe');

        for (const decodedFrames of [0, 1]) {
            const screen = studio({ mode: 'screen', display: () => Promise.resolve(cam({ frames: null, decodedFrames })),
                luma: () => { throw new Error('screen capture should not have a black-picture check'); } });
            await screen.createNewStream();
            assert.strictEqual(screen.calls.posts.length, decodedFrames, 'screen sharing also waits for an observed picture, without a luma check');
        }

        const cantReadPixels = studio({ luma: () => null });
        await cantReadPixels.createNewStream();
        assert.strictEqual(cantReadPixels.calls.posts.length, 1, 'a decoded frame with unreadable pixels is not called black');
        const coarseOnly = studio({ luma: () => ({ mean: 2, p90: 4, p95: 5 }) });
        await coarseOnly.createNewStream();
        assert.strictEqual(coarseOnly.calls.posts.length, 1, 'a low average without black-percentile evidence is not called black');
    });

    await check('a camera that works with a dead microphone goes out, and says it has no sound', async () => {
        const s = studio({ gum: () => Promise.resolve(both({ frames: 30 }, { ended: true })) });
        await s.createNewStream();
        assert.strictEqual(s.calls.posts.length, 1, 'the picture goes out');
        assert.ok(s.calls.toasts.some(([kind, msg]) => kind === 'warning' && msg === 'Your microphone did not start, so the stream goes out without sound'), 'and says it has no sound');
    });

    await check('a phone asked for a screen is told about its camera', async () => {
        const s = studio({ mode: 'screen', phone: true, gum: refuse('NotAllowedError', 'Permission denied') });
        await s.createNewStream();
        assert.deepStrictEqual(fixBox(s.els['gl-golive-fix']).actions, ['Try again', 'Pick another camera', 'Use a screen or an app instead'], 'it is told about its camera, not about a screen');
        assert.ok(s.calls.toasts.some(([kind, msg]) => kind === 'warning' && /cannot share its screen/.test(msg)), 'and why');
        assert.strictEqual(s.calls.posts.length, 0);
    });

    await check('a sound-only choice stays with the stream', async () => {
        const s = studio({ gum: soundOnlyGum });
        const ss = s.createStreamState(null);
        ss._soundOnly = true;
        await s.captureMediaInto(ss);
        assert.deepStrictEqual(s.calls.gum.map((c) => [!!c.video, !!c.audio]), [[false, true]], 'a later re-capture of a sound-only stream asks for the microphone only');
        assert.strictEqual(ss.localStream.getAudioTracks().length, 1);
    });

    await check('screen-share mixer failure releases the display and separately acquired microphone', async () => {
        for (const relaxed of [false, true]) {
            let micAttempts = 0;
            const s = studio({ mode: 'screen',
                gum: () => { if (++micAttempts === 1 && relaxed) return Promise.reject(err('OverconstrainedError')); return Promise.resolve(mic()); },
                ensureMixer: () => { throw err('NotSupportedError', 'No audio mixer'); },
            });
            if (relaxed) s.els['bc-ws-screen-mic-select'] = Object.assign(fakeElement('select'), { value: 'first-mic' });
            await s.createNewStream();
            assert.strictEqual(micAttempts, relaxed ? 2 : 1, 'the microphone was acquired');
            assert.deepStrictEqual(opened.map(t => [t.kind, t.stopped]), [['video', 1], ['audio', 1]]);
            assert.deepStrictEqual(s.calls.posts, [], 'mixer failure never creates a live row');
            assert.deepStrictEqual(s.calls.wired, [], 'nothing is wired on a failed capture');
        }
    });

    await check('the camera bubble on a screen share is opened once the stream exists', async () => {
        const s = studio({ mode: 'screen' });
        s.els['bc-ws-screen-cam'] = Object.assign(fakeElement('input'), { checked: true });
        await s.createNewStream();
        assert.strictEqual(s.calls.posts.length, 1);
        assert.deepStrictEqual(s.calls.order, ['display', 'gum', 'post', 'gum', 'wire'], 'the screen and the microphone, the stream, then the camera bubble');
    });

    await check('one go-live at a time: a second press starts nothing', async () => {
        const calls = { create: [], toasts: [], perm: 0 };
        let release;
        const gate = new Promise((r) => { release = r; });
        const fx = {
            _wsState: { selectedMs: { streaming_method: 'browser', browser_mode: 'camera' }, profile: {} },
            _glPv: { hold: 0, stream: null },
            window: { _glCameraAllowed: true },
            document: { getElementById: () => null },
            broadcastState: { settings: {} },
            toast: (m, k) => calls.toasts.push([k || 'info', m]),
            requestMediaPermissions: async () => { calls.perm++; },
            _wsFlushSave: async () => {},
            createNewStream: async (accept) => { calls.create.push(accept); await gate; },
            console: { warn() {}, error() {}, log() {} },
        };
        const src = 'let _goLiveRunning = false;\n' + extract(workspace, 'goLiveFromWorkspace') + '\n' + extract(workspace, 'startGoLiveFromWorkspace');
        const { goLiveFromWorkspace } = run(src, ['goLiveFromWorkspace'], fx);
        const first = goLiveFromWorkspace('sound-only');
        const second = goLiveFromWorkspace();
        const third = goLiveFromWorkspace('no-picture');
        await new Promise((r) => setImmediate(r));
        assert.deepStrictEqual(calls.create, ['sound-only'], 'a second and a third press while the first is on its way start nothing');
        release();
        await Promise.all([first, second, third]);
        assert.strictEqual(fx._glPv.hold, 0, 'the preview may come back whatever happened');
        await goLiveFromWorkspace();
        assert.deepStrictEqual(calls.create, ['sound-only', null], 'the next press goes live, with nothing carried over');

        fx._wsState.selectedMs = null;
        await goLiveFromWorkspace();
        assert.deepStrictEqual(calls.toasts, [['error', 'Select a stream slot first']], 'no slot: it says so');
        assert.strictEqual(calls.create.length, 2, 'and starts nothing');
        fx._wsState.selectedMs = { streaming_method: 'browser', browser_mode: 'camera' };
        fx.window._glCameraAllowed = false;
        await goLiveFromWorkspace();
        assert.strictEqual(calls.perm, 1, 'the camera is not on yet: the press turns it on');
        assert.strictEqual(calls.create.length, 2, 'and does not go live');
        fx.window._glCameraAllowed = true;
        fx._wsFlushSave = async () => { throw new Error('offline'); };
        await assert.rejects(goLiveFromWorkspace(), /offline/, 'a save that fails is reported');
        fx._wsFlushSave = async () => {};
        await goLiveFromWorkspace();
        assert.strictEqual(calls.create.length, 3, 'and the press after it is not locked out');
    });

    await check('the source keeps the order the tests rely on', async () => {
        const create = extract(bc, 'createNewStream');
        const openedAt = create.indexOf('await captureMediaInto(pending, captureOpts);');
        assert.ok(openedAt > 0 && openedAt < create.indexOf(`const data = await api('/streams', {`), 'the camera or the screen is opened before the stream is made');
        assert.ok(/await captureMediaInto\(pending, captureOpts\);\s*_goLiveMark\('capture'\);/.test(create), 'and the step is marked where it ends');
        const fin = extract(bc, '_cameraAnswerIsFinal');
        const busy = extract(bc, '_cameraAnswerIsBusy');
        for (const n of ['NotAllowedError', 'SecurityError', 'NotSupportedError', 'TimeoutError']) assert.ok(fin.includes(n) && !busy.includes(n), `${n} is the browser's final answer`);
        for (const n of ['NotReadableError', 'TrackStartError', 'AbortError']) assert.ok(busy.includes(n) && !fin.includes(n), `${n} means the camera is busy`);
        assert.ok(/async function goLiveFromWorkspace\(accept = null\) \{\n    if \(_goLiveRunning\) return;\n    _goLiveRunning = true;/.test(workspace), 'the one-at-a-time flag is set before anything is awaited');
        assert.ok(workspace.includes('await startGoLiveFromWorkspace(accept);') && workspace.includes('await createNewStream(accept);'), 'and the choice is passed on');
        assert.ok(devices.includes("function _glMarkPreflight(fix, tail = 'Press Try again above, or use a screen or an app instead.') {"), 'the ready line takes its own ending');
        assert.ok(/function _glShowFix\(fix, \{ box: boxId = 'gl-fix', actions = \[\], preflight \} = \{\}\) \{\n    _glMarkPreflight\(fix, preflight\);/.test(devices), 'and the fix box hands it over');
    });

    if (failed) { console.error(`\n${failed} check(s) failed`); process.exit(1); }
    console.log('\nstudio-media-first: all passed');
    process.exit(0);
})();
