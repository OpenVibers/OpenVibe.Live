/**
 * The live studio on a phone (public/js/broadcast-studio.js; owner, 2026-10-16: "I can't change cameras on the
 * whim… all these buttons that don't really mean anything").
 *
 * - Flip goes front ↔ back in one tap: to the first camera facing the other way (a phone lists its main camera
 *   first, then ultra-wide and others), else to the next camera; one camera says so; screen sharing says to stop it.
 * - Mute and camera off are track.enabled = false, and they hold when the track is replaced (a camera switch, a
 *   recovery) because the studio applies them again every second.
 * - Before going live on a phone, a "Go live" bar presses the slot's own Go Live button while that one is two screens
 *   down, under the title, method, capture mode, quality and devices.
 * - The camera buttons are visible once the camera runs: the live view used to show before capture started, which
 *   hid "Switch Cam" for the whole stream.
 * - The live controls say what they do: "watching" (not "total viewers"), no "WEBRTC" badge, "Test chat voice" /
 *   "Skip spoken message" (not "Test TTS" / "Reset TTS"), and the studio script loads with the broadcast feature.
 *
 * A real browser pass (Chrome's fake camera, phone, sideways phone and desktop) is in the PR; this is what `npm test`
 * can check without one.
 *
 *   node test/broadcast-studio.test.js
 */
'use strict';
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');
const studioSrc = read('public/js/broadcast-studio.js');
const devicesSrc = read('public/js/broadcast-devices.js');
const bc = read('public/js/broadcast.js');
const fragment = read('public/fragments/broadcast.html');
const featuresFile = JSON.parse(read('public/features.json'));
const features = featuresFile.features || featuresFile;
let failures = 0;
async function check(name, fn) {
    try { await fn(); console.log(`  ✓ ${name}`); } catch (err) { failures++; console.log(`  ✗ ${name}\n      ${err && err.stack ? err.stack.split('\n').slice(0, 3).join('\n      ') : err}`); }
}

/** The source of a top-level function declaration, braces matched. */
function extract(src, name) {
    const m = new RegExp(`(?:async )?function ${name}\\(`).exec(src);
    assert.ok(m, `${name}() must exist`);
    let i = src.indexOf('{', m.index);
    let depth = 0;
    for (; i < src.length; i++) {
        if (src[i] === '{') depth++;
        else if (src[i] === '}' && --depth === 0) return src.slice(m.index, i + 1);
    }
    throw new Error(`unbalanced ${name}`);
}

function fakeElement(tag) {
    const kids = [];
    const attrs = {};
    return {
        tagName: String(tag).toUpperCase(), style: {}, dataset: {}, hidden: false, children: kids, className: '', textContent: '',
        classList: { _s: new Set(), add(c) { this._s.add(c); }, remove(c) { this._s.delete(c); }, toggle(c, on) { if (on === undefined ? !this._s.has(c) : on) this._s.add(c); else this._s.delete(c); }, contains(c) { return this._s.has(c); } },
        setAttribute(k, v) { attrs[k] = String(v); }, getAttribute(k) { return attrs[k]; },
        addEventListener() {}, append(...n) { kids.push(...n); }, replaceChildren(...n) { kids.splice(0, kids.length, ...n); },
        querySelector() { return null; }, querySelectorAll() { return []; }, remove() {}, before() {}, focus() {},
    };
}
function track(kind, settings = {}, label = '') {
    return { kind, enabled: true, label, getSettings: () => settings, getCapabilities: () => ({}), applyConstraints: async () => {} };
}

/** Load the studio with a stream whose tracks are `stream`; returns its API and what it called. */
function loadStudio({ stream, cameras = [], screenShare = false }) {
    const calls = { switched: [], toasts: [] };
    const ticks = [];
    const els = {};
    const active = { localStream: stream, streamData: { title: 'Test' } };
    const g = {
        window: { matchMedia: () => ({ matches: true, addEventListener() {} }), addEventListener() {}, innerHeight: 900 },
        document: {
            getElementById: (id) => els[id] || null,
            createElement: fakeElement, createComment: () => fakeElement('#comment'),
            querySelector: () => null, addEventListener() {}, activeElement: null,
            body: { classList: fakeElement('body').classList, append() {} },
        },
        setInterval: (fn) => { ticks.push(fn); return 1; },
        navigator: {}, location: { origin: 'https://openvibe.live' },
        broadcastState: { activeStreamId: 7, settings: { screenShare } },
        // One state per stream, as broadcast.js keeps it (the studio's Mic and Camera switches live on it).
        getActiveStreamState: () => active,
        toast: (msg, kind) => calls.toasts.push([kind || 'info', msg]),
        _enumerateBroadcastVideoInputs: async () => cameras,
        _switchActiveCamera: async (id) => { calls.switched.push(id); },
        syncBroadcastLiveButtonVisibility: () => { calls.synced = (calls.synced || 0) + 1; },
    };
    // eslint-disable-next-line no-new-func
    const getHint = new Function(`${extract(devicesSrc, '_getCameraFacingHint')}; return _getCameraFacingHint;`)();
    g._getCameraFacingHint = getHint;
    // eslint-disable-next-line no-new-func
    new Function(...Object.keys(g), studioSrc)(...Object.values(g));
    return { api: g.window.bcStudio, calls, tick: () => ticks.forEach((f) => f()), els, g };
}

/**
 * The studio mounted with its captions panel, the real caption engines (live-captions.js) and a fake browser
 * recogniser: elements are found by id and their listeners can be fired, so the Captions button is pressed for real.
 */
function loadStudioWithCaptions({ phone = true } = {}) {
    const els = {};
    const vm = require('vm');
    function node(tag) {
        const kids = [];
        const attrs = {};
        const listeners = {};
        const n = {
            tagName: String(tag).toUpperCase(), style: { setProperty() {}, removeProperty() {} }, dataset: {}, hidden: false, children: kids,
            className: '', textContent: '', value: '', disabled: false, offsetHeight: 0,
            classList: { _s: new Set(), add(c) { this._s.add(c); }, remove(c) { this._s.delete(c); }, toggle(c, on) { if (on === undefined ? !this._s.has(c) : on) this._s.add(c); else this._s.delete(c); }, contains(c) { return this._s.has(c); } },
            setAttribute(k, v) { attrs[k] = String(v); if (k === 'id') els[v] = n; if (k === 'hidden') n.hidden = true; }, getAttribute(k) { return attrs[k]; }, removeAttribute(k) { delete attrs[k]; },
            addEventListener(t, f) { (listeners[t] = listeners[t] || []).push(f); }, removeEventListener() {},
            press(t = 'click') { return Promise.all((listeners[t] || []).map((f) => f({ target: n, currentTarget: n, preventDefault() {}, stopPropagation() {} }))); },
            append(...x) { kids.push(...x); }, prepend(...x) { kids.unshift(...x); }, replaceChildren(...x) { kids.splice(0, kids.length, ...x); },
            querySelector() { return node('div'); }, querySelectorAll() { return []; }, remove() {}, before() {}, after() {}, focus() {},
            play: async () => {}, closest() { return null; }, contains() { return false; },
            getBoundingClientRect: () => ({ top: 0, left: 0, width: 0, height: 0 }),
        };
        return n;
    }
    const page = node('section');
    page.classList.add('active');
    els['page-broadcast'] = page;
    els['bc-browser-broadcast'] = node('div');
    for (const id of ['bc-captions-host', 'bc-btn-captions', 'bc-btn-mic-mute']) { els[id] = node('div'); els[id].classList.contains = (c) => els[id].classList._s.has(c); }
    const audio = track('audio');
    const stream = { getAudioTracks: () => [audio], getVideoTracks: () => [], getTracks: () => [audio] };
    const sent = [];
    const recognisers = [];
    function FakeRecognition() { this.stopped = false; this.start = () => {}; this.stop = () => { this.stopped = true; }; recognisers.push(this); }
    const ticks = [];
    const win = {
        matchMedia: () => ({ matches: phone, addEventListener() {} }), addEventListener() {}, removeEventListener() {}, innerHeight: 900,
        __bcCaptionsEnabled: true, webkitSpeechRecognition: FakeRecognition,
        OVLiveCaptionsSendCue: (id, cue) => { sent.push(cue.text); return true; },
    };
    const capCtx = vm.createContext({ window: win, console, Date, Math, JSON, Float32Array, Int16Array, ArrayBuffer, Uint8Array, Error, Promise, Map, Set, setTimeout, clearTimeout });
    vm.runInContext(read('public/js/live-captions.js'), capCtx);
    const streamState = { localStream: stream, streamData: { title: 'Test' } };   // one object, as broadcast.js keeps it: the stream's own switches live on it
    const g = {
        window: win,
        document: {
            getElementById: (id) => els[id] || null, createElement: node, createComment: () => node('#comment'),
            querySelector: () => null, querySelectorAll: () => [], addEventListener() {}, removeEventListener() {}, activeElement: null, hidden: false,
            body: node('body'),
        },
        setInterval: (fn) => { ticks.push(fn); return 1; }, clearInterval() {}, setTimeout: () => 1, clearTimeout() {},
        navigator: { language: 'en-US' }, location: { origin: 'https://openvibe.live' }, localStorage: { getItem: () => null, setItem() {} },
        broadcastState: { activeStreamId: 7, settings: {} },
        getActiveStreamState: () => streamState,
        toast() {}, _enumerateBroadcastVideoInputs: async () => [], _switchActiveCamera: async () => {},
    };
    // eslint-disable-next-line no-new-func
    new Function(...Object.keys(g), studioSrc)(...Object.values(g));
    ticks.forEach((f) => f());   // mounts the studio and its captions panel
    const say = (rec, words) => rec.onresult({ resultIndex: 0, results: [Object.assign([{ transcript: words }], { isFinal: true })] });
    return { api: win.bcStudio, els, audio, sent, recognisers, say, state: g.broadcastState, tick: () => ticks.forEach((f) => f()) };
}

(async () => {
    await check('Mute and camera off disable the tracks, and hold when a track is replaced', async () => {
        const audio = track('audio');
        const video = track('video', { deviceId: 'front', facingMode: 'user' });
        const tracks = { a: [audio], v: [video] };
        const stream = { getAudioTracks: () => tracks.a, getVideoTracks: () => tracks.v, getTracks: () => [...tracks.a, ...tracks.v] };
        const s = loadStudio({ stream });
        s.api.toggleMic();
        s.api.toggleCamera();
        assert.deepStrictEqual([audio.enabled, video.enabled], [false, false]);
        // A camera switch or a recovery hands the stream a new, enabled track: the next tick turns it off again.
        const fresh = track('video', { deviceId: 'back' });
        tracks.v = [fresh];
        s.tick();
        assert.strictEqual(fresh.enabled, false, 'the replaced camera track stays off');
        s.api.toggleMic();
        s.api.toggleCamera();
        assert.deepStrictEqual([audio.enabled, fresh.enabled], [true, true]);
    });

    await check('Flip goes to the main camera facing the other way, then back', async () => {
        const cams = [
            { deviceId: 'b0', label: 'camera2 0, facing back' },
            { deviceId: 'f1', label: 'camera2 1, facing front' },
            { deviceId: 'b2', label: 'camera2 2, facing back' },
        ];
        let current = track('video', { deviceId: 'f1', facingMode: 'user' });
        const stream = { getAudioTracks: () => [], getVideoTracks: () => [current], getTracks: () => [current] };
        const s = loadStudio({ stream, cameras: cams });
        await s.api.flip();
        assert.deepStrictEqual(s.calls.switched, ['b0'], 'front → the first back camera (the main one, not the ultra-wide)');
        current = track('video', { deviceId: 'b0', facingMode: 'environment' });
        await s.api.flip();
        assert.deepStrictEqual(s.calls.switched, ['b0', 'f1'], 'back → front');
    });

    await check('Flip without facing labels goes to the next camera; one camera or a shared screen says so', async () => {
        const cams = [{ deviceId: 'x', label: 'USB Camera' }, { deviceId: 'y', label: 'HD Webcam' }];
        const cur = track('video', { deviceId: 'x' }, 'USB Camera');
        const stream = { getAudioTracks: () => [], getVideoTracks: () => [cur], getTracks: () => [cur] };
        const s = loadStudio({ stream, cameras: cams });
        await s.api.flip();
        assert.deepStrictEqual(s.calls.switched, ['y']);
        const one = loadStudio({ stream, cameras: [cams[0]] });
        await one.api.flip();
        assert.deepStrictEqual([one.calls.switched, one.calls.toasts[0][1]], [[], 'This device has only one camera']);
        const screen = loadStudio({ stream, cameras: cams, screenShare: true });
        await screen.api.flip();
        assert.ok(screen.calls.switched.length === 0 && /sharing your screen/.test(screen.calls.toasts[0][1]));
    });

    await check('the camera buttons show once the camera runs (the live view used to hide them for good)', async () => {
        const stream = { getAudioTracks: () => [], getVideoTracks: () => [], getTracks: () => [] };
        const s = loadStudio({ stream });
        s.tick();
        assert.strictEqual(s.calls.synced, 1, 'a stream appearing re-syncs the live buttons');
        const create = extract(bc, 'createNewStream');
        assert.ok(/wireMediaCapture\(streamData\.id\);\s*\/\/[^\n]*\n\s*syncBroadcastLiveButtonVisibility\(\);/.test(create), 'and again right after capture starts');
        assert.strictEqual((bc.match(/function syncBroadcastLiveButtonVisibility\(/g) || []).length, 1, 'defined once');
    });

    await check('the live controls say what they do', async () => {
        assert.ok(!/total viewers/.test(fragment) && /<strong id="bc-viewer-count">0<\/strong> watching/.test(fragment));
        for (const gone of ['Switch Cam', 'Test TTS', 'Reset TTS', '> Viewer', '> Stats']) assert.ok(!fragment.includes(gone), `no "${gone}"`);
        for (const label of ['Flip camera', 'Choose camera', 'Mute', 'Camera off', 'Stream health', 'Test chat voice', 'Skip spoken message', 'Media requests', 'Hide preview', 'Watch as viewer']) assert.ok(fragment.includes(label), `"${label}"`);
        const status = extract(bc, 'updateBroadcastStatus');
        assert.ok(!/toUpperCase/.test(status) && /connected:\s+\{ text: '',/.test(status), 'no protocol badge ("WEBRTC") while connected');
    });

    await check('before going live on a phone, a "Go live" bar presses the slot\'s own button while it is off screen', async () => {
        const dock = extract(studioSrc, 'syncGoLiveDock');
        assert.ok(/NARROW\.matches && onBroadcastPage\(\)/.test(dock), 'phones on the studio page');
        // Live: no dock (11-30, Maticus and Jackool: the giant End stream on a phone had to go; the studio's small End ends it).
        assert.ok(/localStream\(\)\) mode = null;/.test(dock), 'live: no dock');
        assert.ok(/mode = 'connecting'/.test(dock), 'the dock shows connection progress');
        assert.ok(/real = goLiveButton\(\);[\s\S]{0,400}else if \(real && !inView\(real\)\) mode = !window\._glCameraAllowed/.test(dock), 'without the shared floating action, the dock asks for camera access before it can go live');
        // 2026-11-13 (the owner: "this camera button will flash in and out … a single button with smart positioning"): with
        // openvibe-shared's OVFloat.action the card's own "Turn on camera" and "Go live" float themselves; no copy is drawn.
        assert.ok(/if \(floatActions\(\)\) real = null;/.test(dock), 'the floating action replaces the copied dock for these two');
        const fa = extract(studioSrc, 'floatActions');
        assert.ok(/\['bc-perm-btn', 'bc-ws-golive-btn'\]/.test(fa) && /F\.action\(el, \{ when: \(\) => NARROW\.matches/.test(fa) && /was\.destroy\(\)/.test(fa), 'each button floats once on a phone; a redrawn card replaces its float');
        assert.ok(/function inView\(n\) \{[^}]*getBoundingClientRect\(\)/.test(studioSrc));
        assert.ok(/b && !b\.disabled\) \{ st\.startingSince = Date\.now\(\); b\.click\(\)/.test(dock), 'it clicks the real Go Live button (same checks, same settings)');
        assert.ok(/id="bc-ws-golive-btn"/.test(read('public/js/broadcast-workspace.js')), 'the button it presses exists');
    });

    await check('nothing in the studio takes a phone off the live tab (that ended the owner\'s stream, 10-16)', async () => {
        const chat = read('public/js/chat.js');
        // A redraw (Live names workshop-only commits) keeps the live card's own flag; otherwise it is the caller's opts.live.
        assert.ok(/const live = redraw \? !!\(el && el\._ovLive\) : !!opts\.live;/.test(chat), 'Reload only on a live update card');
        assert.ok(/const reloadable = live && !_broadcastingHere\(\);/.test(chat) &&/if \(reloadable\) \{ const reload = _chatActionBtn\('chat-deploy-reload'[^\n]+top\.append\(reload\)/.test(chat), 'no Reload button for the broadcaster');
        assert.ok(/if \(_broadcastingHere\(\)\) \{[^}]*Reloading would end your stream/.test(chat), 'and a reload click is refused while broadcasting');
        const viewer = extract(bc, 'openViewerPreview');
        assert.ok(/bcStudio\.phone\(\) && getStreamState\(streamId\)\?\.localStream\) \{[\s\S]{0,260}return bcStudio\.showViewer\(player\);/.test(viewer), 'the viewer preview opens in the page on a phone (the player alone, 12-12)');
        const show = extract(studioSrc, 'showViewer');
        assert.ok(/m\.muted = true/.test(show), 'with its sound off (the mic would hear it)');
        assert.ok(!/navigator\.share/.test(studioSrc), 'Copy link, not the system share sheet');
        assert.ok(/addEventListener\('beforeunload'[\s\S]{0,120}localStream\(\)[\s\S]{0,80}preventDefault/.test(studioSrc), 'leaving while live asks first');
        const css = read('public/css/features/broadcast.css');
        assert.ok(/body\.bc-studio-on #bc-chat-messages \.chat-deploy/.test(css), 'update cards stay out of the studio chat');
        assert.ok(/height: min\(24dvh, 180px\)/.test(css), 'the studio chat keeps to the bottom quarter');
    });

    await check('pinch on the picture zooms the camera itself; a double tap is 1x; it holds on a recovery, resets on a flip', async () => {
        // The zoom code from the studio itself, with a camera whose track can zoom 1-8x in 0.1 steps.
        const fnNames = ['zoomRange', 'trackZoom', 'trackDevice', 'showZoom', 'setZoom', 'onZoomTouchStart', 'onZoomTouchMove', 'onZoomTouchEnd', 'keepZoom'];
        const zoomDecl = /const zoom = \{[^\n]*\};/.exec(studioSrc)[0];
        const fingersDecl = /const fingers = [^\n]*;/.exec(studioSrc)[0];
        const applied = [];
        const toasts = [];
        let current = { zoom: 1, deviceId: 'back' };
        let caps = { zoom: { min: 1, max: 8, step: 0.1 } };
        const cam = { getCapabilities: () => caps, getSettings: () => current, applyConstraints: async (c) => { applied.push(c.advanced[0].zoom); current = { ...current, zoom: c.advanced[0].zoom }; } };
        const badge = { hidden: true, textContent: '' };
        const body = `${zoomDecl}\n${fingersDecl}\n${fnNames.map((n) => extract(studioSrc, n)).join('\n')}\nreturn { zoom, ${fnNames.join(', ')} };`;
        // eslint-disable-next-line no-new-func
        const z = new Function('videoTrack', '$', 'say', 'setTimeout', 'clearTimeout', 'Date', body)(() => cam, (id) => (id === 'bcs-zoom' ? badge : null), (m) => toasts.push(m), () => 0, () => {}, Date);
        const settle = () => new Promise((r) => setImmediate(r));
        const touch = (...pts) => ({ touches: pts.map(([x, y]) => ({ clientX: x, clientY: y })), prevented: false, preventDefault() { this.prevented = true; } });

        const start = touch([100, 300], [200, 300]);
        z.onZoomTouchStart(start);
        assert.ok(start.prevented, 'the page does not zoom instead');
        z.onZoomTouchMove(touch([50, 300], [250, 300]));            // fingers twice as far apart
        await settle();
        assert.strictEqual(applied[applied.length - 1], 2, 'twice the distance is 2x, on the camera itself');
        assert.strictEqual(badge.textContent, '2.0×');
        z.onZoomTouchMove(touch([0, 300], [1000, 300]));            // far past the camera's max
        await settle();
        assert.strictEqual(applied[applied.length - 1], 8, 'clamped to what the camera can do');
        z.onZoomTouchEnd(touch());

        // A double tap goes back to 1x.
        z.onZoomTouchStart(touch([10, 10]));
        const second = touch([10, 10]);
        z.onZoomTouchStart(second);
        await settle();
        assert.ok(second.prevented);
        assert.strictEqual(applied[applied.length - 1], 1);

        // Held when a recovery hands the same camera a fresh track at 1x; forgotten when the camera changes.
        z.setZoom(3);
        await settle();
        current = { zoom: 1, deviceId: 'back' };
        z.keepZoom();
        await settle();
        assert.strictEqual(applied[applied.length - 1], 3, 'the same camera gets its zoom back');
        current = { zoom: 1, deviceId: 'front' };
        const before = applied.length;
        z.keepZoom();
        await settle();
        assert.strictEqual(applied.length, before, 'another camera starts at its own 1x');
        assert.strictEqual(z.zoom.level, null);

        // A camera without zoom says so, once, and the page is left alone.
        caps = {};
        const noZoom = touch([100, 300], [200, 300]);
        z.onZoomTouchStart(noZoom);
        z.onZoomTouchStart(touch([100, 300], [200, 300]));
        assert.deepStrictEqual(toasts, ['This camera cannot zoom']);
        assert.strictEqual(noZoom.prevented, false);

        // Every camera change (a flip, or a pick from the camera list) goes through useCamera, which starts it at 1x.
        assert.ok(/zoom\.level = null;\s*\/\/[^\n]*\n\s*await _switchActiveCamera\(choice\.deviceId, \{ quiet: true \}\)/.test(extract(studioSrc, 'useCamera')), 'a flip starts the new camera at 1x');
        assert.ok(/await useCamera\(next\)/.test(extract(studioSrc, 'flip')));
        assert.ok(/attachZoom\(\)/.test(extract(studioSrc, 'mount')) && /detachZoom\(\)/.test(extract(studioSrc, 'unmount')));
        assert.ok(/body\.bc-studio-on \.bc-video-container \{ touch-action: none; \}/.test(read('public/css/features/broadcast.css')), 'the browser leaves the pinch to the studio');
    });

    await check('the studio loads with the broadcast feature, after broadcast.js', async () => {
        const js = features.broadcast.js;
        assert.ok(js.indexOf('/js/broadcast-studio.js') > js.indexOf('/js/broadcast.js'));
        assert.ok(/body\.bc-studio-on \.bc-video-container \{[^}]*position: fixed/.test(read('public/css/features/broadcast.css')));
    });

    await check('sideways the rail is two columns under the top bar (three on the shortest), and the chat stops short of it', async () => {
        // Seven buttons in one column are about 470 px: on a phone on its side (about 330 px) they ran 150 px off the top
        // of the screen and over the top bar (Maticus, 2026-10-26). Measured in Chrome: 844x340 and 740x330 fit in two
        // columns below the bar, 667x290 in three.
        const css = read('public/css/features/broadcast.css');
        const side = /@media \(orientation: landscape\) and \(max-height: 520px\) \{([^@]*)\}\n@media \(orientation: landscape\) and \(max-height: 300px\) \{([^@]*)\}/.exec(css);
        assert.ok(side, 'the sideways rules');
        assert.ok(/\.bcs-rail \{ display: grid; grid-template-columns: repeat\(2, 56px\);[^}]*direction: rtl; \}/.test(side[1]), 'two columns, Flip nearest the edge');
        assert.ok(/\.bcs-btn \{ width: 56px; direction: ltr; \}/.test(side[1]) && /\.bcs-ico \{ width: 40px; height: 40px;/.test(side[1]));
        assert.ok(side[1].includes('body.bc-studio-on #bc-chat-sidebar { right: 128px; }'), 'the chat clears two columns');
        assert.ok(side[2].includes('.bcs-rail { grid-template-columns: repeat(3, 56px); }') && side[2].includes('body.bc-studio-on #bc-chat-sidebar { right: 188px; }'));
    });

    await check('delayed captions paint only from the visible slot\'s own session (Review 6)', async () => {
        // The guard predicate, extracted verbatim, driven through a slot switch with a delayed cue.
        const guardSrc = extract(studioSrc, 'captionSessionCurrent');
        const st = { captionsSession: null };
        let active = 'slot-a';
        // eslint-disable-next-line no-new-func
        const captionSessionCurrent = new Function('st', 'activeId', `${guardSrc}; return captionSessionCurrent;`)(st, () => active);
        const sessA = { id: 'A' };
        const sessB = { id: 'B' };

        st.captionsSession = sessA;
        assert.strictEqual(captionSessionCurrent(sessA, 'slot-a'), true, 'the live session on its own slot paints');
        active = 'slot-b';   // the streamer switches slots; A's engine delivers a delayed cue now
        assert.strictEqual(captionSessionCurrent(sessA, 'slot-a'), false, 'a delayed cue from the switched-away session does not paint');
        st.captionsSession = sessB;
        assert.strictEqual(captionSessionCurrent(sessA, 'slot-a'), false, 'a replaced session never paints again');
        assert.strictEqual(captionSessionCurrent(sessB, 'slot-b'), true, 'the new session on the visible slot paints');
        assert.strictEqual(captionSessionCurrent(null, 'slot-b'), false, 'no session, no paint');
        assert.strictEqual(captionSessionCurrent(sessB, 'slot-a'), false, 'even the live session paints only on its own slot');

        // Wiring: preview, stats, error and the started tail are guarded; the send stays bound
        // to the session-started stream and is NOT behind the preview guard.
        const toggle = extract(studioSrc, 'toggleCaptions');
        const sendAt = toggle.indexOf('OVLiveCaptionsSendCue(sessionStreamId, cue)');
        assert.ok(sendAt >= 0, 'the send is bound to the session-started stream');
        const previewAt = toggle.indexOf("pv.textContent = cue.text");
        const guardBeforePreview = toggle.slice(0, previewAt).lastIndexOf('captionSessionCurrent(bound.session, sessionStreamId)');
        assert.ok(previewAt > guardBeforePreview && guardBeforePreview >= 0, 'the preview write sits behind the session guard');
        assert.ok(toggle.includes('stats.textContent = captionStatsText()') && toggle.indexOf('captionSessionCurrent(bound.session, sessionStreamId)) stats.textContent') > 0, 'the stats write sits behind the guard');
        const onErrorAt = toggle.indexOf('onError:');
        assert.ok(toggle.slice(onErrorAt, onErrorAt + 400).includes('captionSessionCurrent(bound.session, sessionStreamId)'), 'the error note sits behind the guard');
        assert.ok(toggle.includes('bound.session = session;'), 'the bound session is recorded at createSession');
        assert.ok(toggle.includes('gen0 !== studioMountGen') && toggle.indexOf('session.stop()') > toggle.indexOf('gen0 !== studioMountGen'), 'a start finishing after unmount is stopped, never assigned (04:46)');
        assert.ok(/function unmount\(\) \{\s*studioMountGen\+\+;/.test(studioSrc), 'unmount bumps the mount generation first');
    });

    await check('the caption preview says the language of its words (plan 67)', async () => {
        // eslint-disable-next-line no-new-func
        const captionPreviewLang = new Function(`${extract(studioSrc, 'captionPreviewLang')}; return captionPreviewLang;`)();
        assert.strictEqual(captionPreviewLang({ text: 'hola', engine: 'server', lang: 'es' }), 'es', 'a server cue in Spanish');
        assert.strictEqual(captionPreviewLang({ text: 'olá', lang: 'PT-BR' }), 'pt-br', 'a region tag, lower-cased');
        for (const cue of [{ text: 'hi' }, { text: 'hi', lang: 'english' }, { text: 'hi', lang: 'en-"><b' }, { text: 'hi', lang: 7 }, null]) {
            assert.strictEqual(captionPreviewLang(cue), '', `no or a junk language is unknown, not a guess (${JSON.stringify(cue)})`);
        }
        // Wiring: each painted line sets its own language next to its words, behind the same session guard.
        const toggle = extract(studioSrc, 'toggleCaptions');
        assert.ok(toggle.includes('{ pv.textContent = cue.text; pv.lang = captionPreviewLang(cue); }'), 'the preview sets lang with every line it paints');
    });

    await check('a computer has Captions too: a button in its row, the same panel under it, and muted ends them at once', async () => {
        const s = loadStudioWithCaptions({ phone: false });
        assert.ok(!s.els['bcs-captions'], 'no studio on a computer, so no panel yet');
        const cc = s.els['bc-btn-captions'], words = () => cc.children.map((k) => (typeof k === 'string' ? k : '')).join('').trim();
        assert.deepStrictEqual([cc.style.display, words()], ['', 'Captions'], 'the button shows while live');
        s.api.captions();
        const panel = s.els['bcs-captions'];
        assert.ok(panel && s.els['bc-captions-host'].children.includes(panel) && panel.classList._s.has('is-page') && !panel.hidden, 'the panel opens under the row');
        assert.strictEqual(cc.getAttribute('aria-expanded'), 'true');
        assert.strictEqual(s.els['bcs-cap-where'].textContent, 'Viewers see your words on the picture.', 'restreams are named only when they can carry captions');
        s.els['bcs-cap-engine'].value = 'webspeech';
        await s.els['bcs-cap-toggle'].press();
        assert.deepStrictEqual([words(), s.els['bcs-cap-toggle'].textContent], ['Captions on', 'Turn captions off']);
        s.say(s.recognisers[0], 'said on a computer');
        s.api.toggleMic();
        assert.strictEqual(s.api._state.captionsSession, null, 'Mute ends them without waiting for the next tick');
        assert.strictEqual(s.recognisers[0].stopped, true);
        s.say(s.recognisers[0], 'muted words');
        assert.deepStrictEqual([s.sent, words()], [['said on a computer'], 'Captions']);
        s.api.captions();
        assert.strictEqual(panel.hidden, true, 'the same button closes it');
    });

    await check('muted means no captions: browser voices stop and nothing muted reaches viewers (12-23)', async () => {
        // Mute disables the stream's track, but browser voices listen to the default mic, not that track: before
        // this, words said while muted were still recognised (by the browser maker) and sent to viewers as captions.
        const s = loadStudioWithCaptions();
        const btn = s.els['bcs-cap-toggle'];
        assert.ok(btn && s.els['bcs-cap-engine'], 'the captions panel is mounted');
        s.els['bcs-cap-engine'].value = 'webspeech';
        await btn.press();
        assert.ok(s.api._state.captionsSession, 'browser-voice captions are on');
        const rec = s.recognisers[0];
        s.say(rec, 'before mute');
        s.api.toggleMic();
        assert.strictEqual(s.audio.enabled, false, 'Mute disabled the track');
        assert.strictEqual(s.api._state.captionsSession, null, 'Mute stops the captions session');
        assert.strictEqual(rec.stopped, true, 'and the browser recogniser stops listening');
        s.say(rec, 'muted words');
        s.tick();
        assert.deepStrictEqual(s.sent, ['before mute'], 'no word said while muted is sent to viewers');
        assert.ok(/muted/.test(s.els['bcs-cap-note'].textContent), 'the note says why captions stopped');

        // While muted, Turn captions on refuses: no recogniser is made.
        await btn.press();
        assert.strictEqual(s.recognisers.length, 1, 'no recogniser starts while muted');
        assert.strictEqual(s.api._state.captionsSession, null, 'no session while muted');
        assert.ok(/muted/.test(s.els['bcs-cap-note'].textContent), 'the note says to unmute first');

        // Muted while starting, with another slot shown by the time it finishes (so no repaint stops it): the
        // started session is stopped, never kept.
        s.api.toggleMic();
        const pressed = btn.press();
        s.api.toggleMic();
        s.state.activeStreamId = 8;
        await pressed;
        s.state.activeStreamId = 7;
        assert.strictEqual(s.recognisers.length, 2, 'the start began before Mute');
        assert.strictEqual(s.recognisers[1].stopped, true, 'a start that finishes muted stops its recogniser');
        assert.strictEqual(s.api._state.captionsSession, null, 'and is never assigned');

        // Each send checks again: a cue landing while the mic is off (before any tick) is not sent.
        s.api.toggleMic();
        await btn.press();
        const rec3 = s.recognisers[2];
        assert.ok(s.api._state.captionsSession && !rec3.stopped, 'captions on again after unmuting');
        s.api._state.micOff = true;
        s.say(rec3, 'between mute and the next tick');
        assert.deepStrictEqual(s.sent, ['before mute'], 'the send itself refuses while muted');
    });

    if (failures) { console.log(`\n${failures} failed`); process.exit(1); }
    console.log('\nall passed');
})();
