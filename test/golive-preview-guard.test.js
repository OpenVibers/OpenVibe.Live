/**
 * The go-live card's preview camera comes back by itself (public/js/broadcast-workspace.js _glPvGuard; the owner,
 * 2026-12-11: "the camera just freezes randomly"). A phone takes the camera away in another app; the card kept the last
 * frame because the same choice is not opened again. openvibe-shared's OVCapture.guard opens it again; the page:
 *   - watches every 8 s, and hands the guard the preview only while it is on screen and not under Test privately
 *     (Chrome pauses a muted video off screen: a paused preview must not count as a frozen camera);
 *   - puts the new camera in the preview and keeps the microphone that survived;
 *   - stops the guard with the preview.
 *
 *   node test/golive-preview-guard.test.js
 */
'use strict';
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const src = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'broadcast-workspace.js'), 'utf8');
const fn = (name) => {
    const start = src.search(new RegExp(`(async )?function ${name}\\(`));
    assert.ok(start >= 0, name);
    let i = src.indexOf('{', src.indexOf(')', start)), depth = 0;
    for (; i < src.length; i++) { if (src[i] === '{') depth++; else if (src[i] === '}' && --depth === 0) break; }
    return src.slice(start, i + 1);
};

const track = (kind, state = 'live') => ({ kind, readyState: state, stopped: 0, stop() { this.stopped++; } });
const stream = (tracks) => ({
    tracks,
    getTracks: () => tracks,
    getVideoTracks: () => tracks.filter((t) => t.kind === 'video'),
    getAudioTracks: () => tracks.filter((t) => t.kind === 'audio'),
});

function page({ testing = false, rect = { width: 320, top: 100, bottom: 400 } } = {}) {
    const calls = { guards: [], stops: 0, meters: 0, played: 0 };
    const video = { srcObject: null, getBoundingClientRect: () => rect, play: async () => { calls.played++; } };
    const env = {
        _glPv: {},
        console: { log() {} },
        MediaStream: function MediaStream(tracks) { return stream(tracks); },
        document: {
            getElementById: (id) => (id === 'gl-preview-video' ? video : null),
            body: { classList: { contains: (c) => c === 'bc-testing' && testing } },
        },
    };
    env.OVCapture = {
        guard: (s, o) => { calls.guards.push({ s, o }); return { stop: () => { calls.stops++; } }; },
        meter: () => { calls.meters++; return () => {}; },
    };
    env.window = { OVCapture: env.OVCapture, innerHeight: 800 };
    vm.createContext(env);
    vm.runInContext(`${fn('_glPvMeter')}\n${fn('_glPvLight')}\n${fn('_glPvGuard')}\nthis._glPvGuard = _glPvGuard;`, env);   // 12-12: the camera that comes back is watched for light too
    return { env, calls, video };
}

// Watches every 8 s, with the preview while it is on screen.
{
    const { env, calls, video } = page();
    const cam = track('video');
    const mic = track('audio');
    env._glPv.stream = stream([cam, mic]);
    env._glPvGuard(env._glPv.stream, 'camera_and_mic');
    assert.strictEqual(calls.guards.length, 1, 'the preview camera is guarded');
    const o = calls.guards[0].o;
    assert.strictEqual(o.everyMs, 8000, 'checked every 8 s in view');
    assert.strictEqual(o.video(), video, 'the preview on screen is the frame check');

    // A camera-only reopen: the new camera, the microphone that survived.
    const fresh = stream([track('video')]);
    o.onReplace(fresh, env._glPv.stream);
    assert.notStrictEqual(env._glPv.stream, fresh, 'a new stream for the preview');
    // (Arrays from the page's realm: compare the tracks themselves.)
    const shown = env._glPv.stream.getTracks();
    assert.strictEqual(shown.length, 2, 'a camera and a microphone');
    assert.strictEqual(shown[0], fresh.getVideoTracks()[0], 'the new camera');
    assert.strictEqual(shown[1], mic, 'the microphone is kept');
    assert.strictEqual(video.srcObject, env._glPv.stream, 'the preview shows it');
    assert.strictEqual(calls.played, 1, 'and plays');
    assert.strictEqual(calls.meters, 0, 'the meter stays on the same microphone');

    // A new guard replaces the old one.
    env._glPvGuard(env._glPv.stream, 'camera_and_mic');
    assert.strictEqual(calls.stops, 1, 'one guard at a time');
}

// Off screen or under Test privately: no frame check (a paused preview is not a frozen camera).
{
    const { env, calls } = page({ rect: { width: 320, top: -500, bottom: -100 } });
    env._glPvGuard(stream([track('video')]), 'camera_only');
    assert.strictEqual(calls.guards[0].o.video(), null, 'scrolled away: the guard cannot judge frames');
}
{
    const { env, calls } = page({ testing: true });
    env._glPvGuard(stream([track('video')]), 'camera_only');
    assert.strictEqual(calls.guards[0].o.video(), null, 'under Test privately: the test studio has its own video');
}

// No camera, or an openvibe-shared without the guard: nothing.
{
    const { env, calls } = page();
    env._glPvGuard(stream([track('audio')]), 'mic_only');
    assert.strictEqual(calls.guards.length, 0, 'a microphone alone is not guarded');
    delete env.OVCapture.guard;
    env._glPvGuard(stream([track('video')]), 'camera_only');
    assert.strictEqual(calls.guards.length, 0, 'an older openvibe-shared: no guard, no error');
}

// The preview's end ends the guard.
assert.match(fn('_glPreviewStop'), /_glPv\.guard\.stop\(\)/, 'stopping the preview stops its guard');
assert.match(fn('_glPreviewStart'), /_glPvGuard\(stream, mode\)/, 'every preview camera is guarded');

console.log('golive-preview-guard: all checks passed');
