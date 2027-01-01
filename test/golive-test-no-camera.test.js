'use strict';

/**
 * The phone's private test studio with no live camera (plan 14; 12-12 new-account walk at 390: a phone with no camera
 * or microphone still read "Turning on the camera…" while nothing was turning on).
 *
 * The real _glTestStudio runs here against fake streams and elements:
 *   - opened with no camera, it shows "No camera or microphone" over the picture, and says nothing is turning on;
 *   - a camera that failed to open gives the card's own words (which camera, another app);
 *   - a camera that stops while the test is open shows it at the next look, a microphone alone says viewers only hear
 *     you, and a camera that comes back (or is opening: Flip, Settings) hides it;
 *   - Camera off in the test is a choice, not a missing camera;
 *   - a microphone muted with the test's Mic is not promised to viewers (Go live carries it off).
 *
 *   node test/golive-test-no-camera.test.js
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const src = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'broadcast-workspace.js'), 'utf8');

/** The source of a top-level function declaration, braces matched. */
function extract(name) {
    const m = new RegExp(`(?:async )?function ${name}\\(`).exec(src);
    assert.ok(m, `${name}() must exist`);
    let i = m.index + m[0].length;
    for (let p = 1; p > 0; i++) { if (src[i] === '(') p++; else if (src[i] === ')') p--; }
    i = src.indexOf('{', i);
    let depth = 0;
    for (; i < src.length; i++) {
        if (src[i] === '{') depth++;
        else if (src[i] === '}' && --depth === 0) return src.slice(m.index, i + 1);
    }
    throw new Error(`unbalanced ${name}`);
}
const hasFn = (n) => new RegExp(`function ${n}\\(`).test(src);
const fns = ['_glTestHold', '_glTestStudio', '_glTestNoCamera'].filter((n) => n !== '_glTestNoCamera' || hasFn(n)).map(extract).join('\n');

const track = (kind) => ({ kind, enabled: true, readyState: 'live', stop() { this.readyState = 'ended'; } });
function streamOf(...list) {
    return { getAudioTracks: () => list.filter((t) => t.kind === 'audio'), getVideoTracks: () => list.filter((t) => t.kind === 'video'), getTracks: () => list.slice() };
}
const classList = () => ({ _s: new Set(), add(c) { this._s.add(c); }, remove(c) { this._s.delete(c); }, toggle(c, on) { if (on === undefined ? !this._s.has(c) : on) this._s.add(c); else this._s.delete(c); }, contains(c) { return this._s.has(c); } });
function el(tag) {
    const kids = [];
    return {
        tagName: String(tag).toUpperCase(), children: kids, textContent: '', classList: classList(), attrs: {}, listeners: {},
        setAttribute(k, v) { this.attrs[k] = v; }, addEventListener(t, fn) { this.listeners[t] = fn; }, append(...n) { kids.push(...n); },
        remove() {}, play: async () => {},
    };
}
const walk = (n, f) => { if (!n || typeof n !== 'object') return null; if (f(n)) return n; for (const k of n.children || []) { const r = walk(k, f); if (r) return r; } return null; };
const byClass = (n, c) => walk(n, (x) => String(x.attrs && x.attrs.class).split(' ').includes(c));
const text = (n) => (n.children.length ? n.children.map((k) => (typeof k === 'object' ? text(k) : String(k))).join(' ') : n.textContent).replace(/\s+/g, ' ').trim();

function load({ stream = null, failed = '', note = '', starting = false } = {}) {
    const polls = [];
    const labels = [];
    const noteEl = { textContent: note };
    const g = {
        window: {}, document: { createElement: el, body: { classList: classList(), append() {} }, getElementById: (id) => (id === 'gl-pv-note' ? noteEl : null) },
        setInterval: (fn) => { polls.push(fn); return polls.length; }, clearInterval: () => {},
        localStorage: { getItem: () => null },
        _glPv: { stream, failed, starting },
        _GL_TEST_SECONDS: 30,
        _glTestLabel: (t) => labels.push(t), _glPreviewControl: () => {}, _glTestGoLive: () => {},
    };
    // eslint-disable-next-line no-new-func
    const api = new Function(...Object.keys(g), `let _glTS = null;
        function _glTestStudioEnd() { _glTS = null; }
        ${fns}
        return { open: _glTestStudio, ts: () => _glTS };`)(...Object.values(g));
    api.open();
    const root = api.ts().root;
    const look = () => polls[0]();   // the test's own 500 ms follow of the card's camera
    const none = () => byClass(root, 'bcs-test-none');
    return { g, root, look, none, labels, press: (act) => { const b = walk(root, (x) => x.attrs && x.attrs['data-act'] === act); b.listeners.click({ currentTarget: b }); } };
}
const shown = (t) => { const n = t.none(); assert.ok(n, 'the test has a no-camera state'); return n.hidden ? null : text(n); };

// 1. Opened with no camera at all (a phone without one, or it was never allowed).
{
    const t = load();
    assert.strictEqual(shown(t), 'No camera or microphone End the test, then turn them on in the card.', 'the test says what is missing and what to do');
    assert.strictEqual(t.none().attrs.role, 'status', 'a screen reader hears it');
    assert.ok(!t.labels.includes('Turning on the camera…'), 'nothing claims a camera is turning on');
}

// 2. The camera failed to open: the card's own reason.
{
    const t = load({ failed: 'camera|default|default|720', note: 'Another app is using the camera. Close it, then try again.' });
    assert.strictEqual(shown(t), 'No camera or microphone Another app is using the camera. Close it, then try again.');
    const stale = load({ failed: '', note: 'Allow the camera and microphone below to see how viewers see you.' });
    assert.strictEqual(shown(stale), 'No camera or microphone End the test, then turn them on in the card.', 'an old hint is not read as a failure');
}

// 3. Live camera: hidden. It stops mid-test: shown at the next look. A microphone alone, and a camera opening again.
{
    const mic = track('audio');
    const cam = track('video');
    const t = load({ stream: streamOf(mic, cam) });
    assert.strictEqual(shown(t), null, 'a live camera: no note');
    t.press('cam');
    t.look();
    assert.strictEqual(shown(t), null, 'Camera off in the test is a choice, not a missing camera');
    cam.stop();
    t.look();
    assert.strictEqual(shown(t), 'No camera Viewers will only hear you.', 'the camera stopped: only the microphone is left');
    mic.stop();
    t.look();
    assert.strictEqual(shown(t), 'No camera or microphone End the test, then turn them on in the card.');
    t.g._glPv.stream = null;
    t.g._glPv.starting = true;
    t.look();
    assert.strictEqual(shown(t), null, 'a camera opening (Flip, Settings) is not called missing');
    t.g._glPv.starting = false;
    t.g._glPv.stream = streamOf(track('audio'), track('video'));
    t.look();
    assert.strictEqual(shown(t), null, 'the camera came back: the note goes');
}

// 3b. muted-mic-only: Mic muted in the test, then the camera stops. The microphone is live but off (and Go live carries
// it off), so nothing promises viewers will hear you; unmuting says so at once, and a microphone that ends is neither.
{
    const mic = track('audio');
    const cam = track('video');
    const t = load({ stream: streamOf(mic, cam) });
    t.press('mic');
    assert.strictEqual(mic.enabled, false, 'Mic in the test turns the track off');
    cam.stop();
    t.look();
    assert.strictEqual(shown(t), 'No camera, microphone muted Viewers get nothing until you turn Mic back on.', 'a muted microphone is not promised to viewers');
    t.press('mic');
    assert.strictEqual(shown(t), 'No camera Viewers will only hear you.', 'unmuted: viewers hear you, said at the press');
    t.press('mic');
    assert.strictEqual(shown(t), 'No camera, microphone muted Viewers get nothing until you turn Mic back on.', 'muted again, said at the press');
    mic.stop();
    t.look();
    assert.strictEqual(shown(t), 'No camera or microphone End the test, then turn them on in the card.', 'the microphone ended too: neither device');
}

// 4. The look is a card in the theme's colours, above the rail and the foot, gone while going live.
{
    const css = fs.readFileSync(path.join(__dirname, '..', 'public', 'css', 'features', 'broadcast.css'), 'utf8');
    const rule = (sel) => { const i = css.indexOf(`\n${sel} {`); assert.ok(i >= 0, `${sel} is styled`); return css.slice(i, css.indexOf('}', i)); };
    const box = rule('.bcs-test-none');
    assert.ok(/background: var\(--bg-card\)/.test(box) && /color: var\(--text-primary\)/.test(box) && !/#[0-9a-f]{3,6}\b|rgba?\(/i.test(box), 'theme tokens only');
    assert.ok(/width: min\(320px, calc\(100vw - 132px\)\)/.test(box), 'clear of the rail at 390 px');
    assert.ok(/\.bcs-test-none\[hidden\] \{ display: none; \}/.test(css), 'hidden means gone');
    assert.ok(/\.bcs-test\.is-going \.bcs-test-none \{ display: none; \}/.test(css), 'not shown while going live');
}

console.log('golive-test-no-camera: all passed');
