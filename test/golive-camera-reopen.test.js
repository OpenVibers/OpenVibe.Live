/**
 * Going live on a phone that cannot reopen its camera at once (12-13, @savita on Android 10 / Chrome 138: 5 of 8 go-lives
 * ended "Could not access any camera or microphone", one 1 m 45 s after Go live; the others took 20-43 s to connect):
 *   - a camera request that answers after its timeout lets its camera go (it held the camera for nobody before);
 *   - a busy camera (NotReadableError, AbortError) is asked once more after a short pause;
 *   - the Go live preview's open camera and mic go to the studio when they are the ones asked for (no reopen);
 *   - a failed go-live reports the browser's own reasons, and every go-live reports how it went on that device.
 *
 *   node test/golive-camera-reopen.test.js
 */
'use strict';
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const read = (p) => fs.readFileSync(path.join(__dirname, '..', p), 'utf8');
const devices = read('public/js/broadcast-devices.js');
const broadcast = read('public/js/broadcast.js');
const workspace = read('public/js/broadcast-workspace.js');
const routes = read('server/streaming/routes.js');

function extract(src, name) {
    const m = new RegExp(`(?:async )?function ${name}\\(`).exec(src);
    assert.ok(m, `${name}() must exist`);
    let i = m.index + m[0].length;
    for (let parens = 1; parens; i++) { if (src[i] === '(') parens++; else if (src[i] === ')') parens--; }
    i = src.indexOf('{', i);
    for (let depth = 0; i < src.length; i++) {
        if (src[i] === '{') depth++;
        else if (src[i] === '}' && --depth === 0) return src.slice(m.index, i + 1);
    }
    throw new Error(`unbalanced ${name}`);
}

const track = (kind, deviceId) => ({ kind, readyState: 'live', stopped: false, getSettings: () => ({ deviceId }), stop() { this.stopped = true; this.readyState = 'ended'; } });
const stream = (tracks) => ({ getTracks: () => tracks, getVideoTracks: () => tracks.filter((t) => t.kind === 'video'), getAudioTracks: () => tracks.filter((t) => t.kind === 'audio') });

function gumWith(getUserMedia) {
    const ctx = { console: { warn() {} }, setTimeout, clearTimeout, Object, window: { matchMedia: () => ({ matches: false }) },
        navigator: { mediaDevices: { getSupportedConstraints: () => ({}), getUserMedia } } };
    vm.createContext(ctx);
    vm.runInContext(`${extract(devices, '_withCameraZoom')}\n${extract(devices, '_getUserMediaWithTimeout')}\nthis.gum = _getUserMediaWithTimeout;`, ctx);
    return ctx.gum;
}

(async () => {
    // A late answer lets its camera go.
    const late = stream([track('video', 'cam'), track('audio', 'mic')]);
    let gum = gumWith(() => new Promise((ok) => setTimeout(() => ok(late), 120)));
    await assert.rejects(gum({ video: true, audio: true }, 40), (e) => e.name === 'TimeoutError', 'the timeout has a name');
    await new Promise((r) => setTimeout(r, 200));
    assert.ok(late.getTracks().every((t) => t.stopped), 'the camera that came too late is let go');

    // A busy camera: once more after a pause, within the timeout.
    let calls = 0;
    const ok = stream([track('video', 'cam'), track('audio', 'mic')]);
    gum = gumWith(async () => { calls++; if (calls === 1) throw Object.assign(new Error('Could not start video source'), { name: 'NotReadableError' }); return ok; });
    const got = await gum({ video: true, audio: true }, 5000);
    assert.strictEqual(got, ok);
    assert.strictEqual(calls, 2, 'asked once more');
    calls = 0;
    gum = gumWith(async () => { calls++; throw Object.assign(new Error('Permission denied'), { name: 'NotAllowedError' }); });
    await assert.rejects(gum({ video: true }, 5000), (e) => e.name === 'NotAllowedError');
    assert.strictEqual(calls, 1, 'a refusal is not asked again');

    // The preview's camera and mic go to the studio when they are the ones asked for.
    const take = (() => { const ctx = { window: {}, Date }; vm.createContext(ctx); vm.runInContext(`${extract(broadcast, '_takeGoLiveHandoff')}\nthis.take = _takeGoLiveHandoff;`, ctx); return ctx; })();
    const fresh = stream([track('video', 'back'), track('audio', 'mic1')]);
    take.window._glHandoff = { stream: fresh, at: Date.now() };
    assert.strictEqual(take.take({ forceCamera: 'back', forceAudio: 'mic1', hasExplicitCamera: true, hasExplicitAudio: true }), fresh, 'the same devices: taken');
    assert.strictEqual(take.window._glHandoff, null, 'and taken once');
    const other = stream([track('video', 'front'), track('audio', 'mic1')]);
    take.window._glHandoff = { stream: other, at: Date.now() };
    assert.strictEqual(take.take({ forceCamera: 'back', hasExplicitCamera: true }), null, 'another camera: not taken');
    assert.ok(other.getTracks().every((t) => t.stopped), 'and let go so the studio can open its own');
    const old = stream([track('video', 'cam'), track('audio', 'mic')]);
    take.window._glHandoff = { stream: old, at: Date.now() - 120000 };
    assert.strictEqual(take.take({}), null, 'a stale one: not taken');

    // Wired: the preview hands over at Go live, the studio takes it before opening, mic/camera-only let it go.
    assert.ok(/window\._glHandoff = handoff;\s*_glPv\.stream = null;/.test(workspace), 'Go live hands the preview over instead of stopping it');
    assert.ok(workspace.indexOf('window._glHandoff = handoff;') < workspace.indexOf('_glPreviewStop();', workspace.indexOf('window._glHandoff = handoff;') - 2000), 'before the preview stops');
    assert.ok(/const handed = _takeGoLiveHandoff\([^;]*;\s*if \(handed\) \{[^}]*\}\s*const tried = \[\];[^\n]*\n\s*if \(!ss\.localStream\) try \{\s*ss\.localStream = await _getUserMediaWithTimeout/.test(broadcast), 'the studio takes it before asking');
    assert.ok(/\(s\.micOnly \|\| s\.cameraOnly \|\| soundOnly\) && window\._glHandoff\) _takeGoLiveHandoff/.test(broadcast), 'mic-only, camera-only and a sound-only choice let it go');

    // The reports: the browser's own reasons on a failure, how it went on every go-live, a country and never an address.
    assert.ok(/name: \(lastErr && lastErr\.name\) \|\| 'Error',\s*causes:/.test(broadcast), 'the real reason rides along');
    assert.ok(broadcast.includes("kind: 'ok', stream_id: streamData.id"), 'a go-live that worked reports too');
    assert.ok(/function _goLiveDiag\(ss\)[\s\S]*navigator\.connection[\s\S]*navigator\.userAgentData[\s\S]*getSettings\(\)/.test(broadcast), 'connection, device hints, camera');
    assert.ok(routes.includes("cc=${clip(req.get('cf-ipcountry') || '-', 3)}"), 'the server adds the country');
    const diag = routes.slice(routes.indexOf("router.post('/diag-log'"), routes.indexOf('});', routes.indexOf("router.post('/diag-log'")));
    assert.ok(!/req\.ip|x-forwarded-for|cf-connecting-ip|remoteAddress/i.test(diag), 'and never an address');

    console.log('go-live camera: a late camera let go, a busy one asked again, the preview handed over, the reports say why and how');
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
