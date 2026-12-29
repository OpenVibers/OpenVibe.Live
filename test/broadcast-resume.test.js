/**
 * Back in front after another app (public/js/broadcast.js _bcResumeAfterBackground; owner, 2026-10-27: "it froze after
 * I switched apps real quick"). A phone gives the camera to the other app; on return the same camera is opened again
 * and swapped in place (_switchActiveCamera force), never a full restart, and only when it is actually stale. The phone
 * watchdog (broadcast-state.js) does nothing while the tab is hidden, and a recovery waits for the tab to be in front.
 *
 *   node test/broadcast-resume.test.js
 */
'use strict';
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const src = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'broadcast.js'), 'utf8');
const fn = (name) => {
    const start = src.search(new RegExp(`(async )?function ${name}\\(`));
    assert.ok(start >= 0, name);
    let i = src.indexOf('{', src.indexOf(')', start)), depth = 0;
    for (; i < src.length; i++) { if (src[i] === '{') depth++; else if (src[i] === '}' && --depth === 0) break; }
    return src.slice(start, i + 1);
};

function harness({ track, frames, mic, switchFails = false, streaming = true, micOnly = false, elsewhere = false }) {
    const calls = { switched: [], recovery: [], signalling: 0, played: 0, mix: [], status: [], toasts: [] };
    const preview = { srcObject: {}, paused: true, offsetParent: {}, play: async () => { calls.played++; } };
    const env = {
        WebSocket: { OPEN: 1 },
        document: { getElementById: (id) => (id === 'bc-video-preview' ? preview : null) },
        broadcastState: { activeStreamId: 5, settings: { screenShare: false, forceAudio: 'default', micOnly } },
        console: { log() {}, warn() {} },
        _trackFrameCount: () => null,
        _getPreferredCameraId: () => 'cam-main',
        // The new socket's answer (broadcast.js connectSignaling: the welcome, or a close). `elsewhere`: the server said the
        // stream goes on in another page (4011), and this page let it go (its state is gone).
        connectSignaling: () => { calls.signalling++; ss._answered = new Promise((r) => setTimeout(() => { if (elsewhere) gone = true; r(); }, 20)); },
        updateBroadcastStatus: (s) => calls.status.push(s),
        updateBroadcastStatusFromConnections: () => calls.status.push('from-connections'),
        _switchActiveCamera: async (id, opts) => { calls.switched.push([id, opts]); if (switchFails) throw new Error('NotReadableError'); },
        scheduleMediaRecovery: (id, reason) => calls.recovery.push(reason),
        _getUserMediaWithTimeout: async () => ({ getAudioTracks: () => [{ readyState: 'live' }] }),
        buildAudioConstraints: () => ({}),
        _mixSetSource: (ss, key) => calls.mix.push(key),
        isStreaming: () => streaming,
        toast: (m) => calls.toasts.push(m),
    };
    const ss = {
        localStream: { getVideoTracks: () => [track] },
        signalingWs: { readyState: 3 }, signalingReconnectTimer: null, signalingIntentionalClose: false,
        _audioMix: { ctx: { state: 'running' }, mic: mic ? { stream: { getAudioTracks: () => [mic] } } : null },
    };
    let gone = false;
    env.getActiveStreamState = () => (gone ? null : ss);
    // _bcFramesFlowing asks the preview for its next frame: answer as the test says.
    preview.requestVideoFrameCallback = (cb) => { if (frames) setTimeout(cb, 5); };
    const run = new Function(...Object.keys(env), `${fn('_bcFramesFlowing')}\n${fn('_bcResumeAfterBackground')}\nreturn _bcResumeAfterBackground;`)(...Object.values(env));
    return { run, calls, ss };
}

(async () => {
    // 12-11 (the owner: "I started stream, ended stream … and then when it went back out it froze again"): the preview's
    // camera comes back too, with nothing a live stream needs (no signalling, no full restart).
    let p = harness({ streaming: false, track: { readyState: 'ended', enabled: true, getSettings: () => ({ deviceId: 'cam-front' }) }, frames: false });
    await p.run(20000);
    assert.deepStrictEqual(p.calls.switched, [['cam-front', { force: true, quiet: true }]], 'the preview camera is opened again');
    assert.strictEqual(p.calls.signalling, 0, 'no stream socket before going live');
    assert.ok(!p.calls.status.includes('from-connections'));
    p = harness({ streaming: false, switchFails: true, track: { readyState: 'ended', enabled: true, getSettings: () => ({ deviceId: 'cam-front' }) }, frames: false });
    await p.run(20000);
    assert.deepStrictEqual(p.calls.recovery, [], 'no live media recovery for a preview');
    assert.ok(/Turn on camera/.test(p.calls.toasts[0] || ''), 'it says how to open it again');
    const handler = require('fs').readFileSync(require('path').join(__dirname, '../public/js/broadcast.js'), 'utf8');
    assert.ok(/if \(!away \|\| _bcResuming\) return;\s*\n\s*if \(!isStreaming\(\) && !\(getActiveStreamState\(\) && getActiveStreamState\(\)\.localStream\)\) return;/.test(handler), 'the return to the page checks the preview too');

    // A track that ended: the same camera is opened again in place, quietly; the signalling socket comes back now.
    let h = harness({ track: { readyState: 'ended', enabled: true, getSettings: () => ({ deviceId: 'cam-back' }) }, frames: false });
    await h.run(20000);
    assert.deepStrictEqual(h.calls.switched, [['cam-back', { force: true, quiet: true }]]);
    assert.strictEqual(h.calls.recovery.length, 0, 'no full restart');
    assert.strictEqual(h.calls.signalling, 1, 'a closed signalling socket reconnects at once');
    assert.strictEqual(h.calls.played, 1, 'the paused preview plays again');

    // 12-29 (a stream open in two pages of an iPhone): back in front, the page first hears from the server. Told the stream
    // goes on in another page, it opens neither the camera nor the microphone (the other page holds them on an iPhone).
    h = harness({ elsewhere: true, track: { readyState: 'ended', enabled: true, getSettings: () => ({ deviceId: 'cam-back' }) }, frames: false,
        mic: { readyState: 'ended', getSettings: () => ({ deviceId: 'mic-1' }) } });
    assert.strictEqual(await h.run(20000), 'elsewhere');
    assert.deepStrictEqual({ switched: h.calls.switched, mix: h.calls.mix, recovery: h.calls.recovery }, { switched: [], mix: [], recovery: [] },
        'no camera, no microphone, no recovery');

    // Live but sending nothing (frozen): opened again too.
    h = harness({ track: { readyState: 'live', enabled: true, getSettings: () => ({ deviceId: 'cam-front' }) }, frames: false });
    await h.run(5000);
    assert.deepStrictEqual(h.calls.switched.map((c) => c[0]), ['cam-front']);

    // Frames flowing: nothing is touched.
    h = harness({ track: { readyState: 'live', enabled: true, getSettings: () => ({ deviceId: 'cam-front' }) }, frames: true });
    await h.run(5000);
    assert.deepStrictEqual(h.calls.switched, [], 'a working camera is left alone');

    // A camera the streamer turned off sends nothing on purpose: left alone.
    h = harness({ track: { readyState: 'live', enabled: false, getSettings: () => ({ deviceId: 'cam-front' }) }, frames: false });
    await h.run(5000);
    assert.deepStrictEqual(h.calls.switched, []);

    // The microphone the other app took is opened again into the mix.
    h = harness({ track: { readyState: 'live', enabled: true, getSettings: () => ({}) }, frames: true, mic: { readyState: 'ended', getSettings: () => ({ deviceId: 'mic-1' }) } });
    await h.run(5000);
    assert.deepStrictEqual(h.calls.mix, ['mic']);

    // Reopening fails: the full recovery runs now, its 60 s cooldown cleared (a second app switch used to never recover).
    h = harness({ track: { readyState: 'ended', enabled: true, getSettings: () => ({ deviceId: 'cam-back' }) }, frames: false, switchFails: true });
    h.ss._lastRecoveryCompletedAt = Date.now();
    await h.run(5000);
    assert.deepStrictEqual(h.calls.recovery, ['camera lost while away']);
    assert.strictEqual(h.ss._lastRecoveryCompletedAt, 0, 'the cooldown does not apply');

    // The phone watchdog sits out the background, and a recovery waits for the tab to be in front.
    const state = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'broadcast-state.js'), 'utf8');
    assert.ok(/if \(mobile && typeof document !== 'undefined' && document\.hidden\) \{\s*lastSuccessfulFrame = Date\.now\(\);/.test(state), 'the watchdog pauses while hidden on a phone');
    assert.ok(src.includes("if (document.hidden && isMobileBroadcaster()) {"), 'a recovery is not started from the background');
    // Chat reconnects the moment the tab is in front.
    const chat = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'chat.js'), 'utf8');
    // 12-10: and after a minute or more away it reconnects even a socket that looks open (it may be dead).
    assert.ok(/visibilitychange[\s\S]{0,1600}_chatReconnectDelay = CHAT_RECONNECT_BASE;[\s\S]{0,400}_reconnectChatWs\(chatStreamId \?\? null\);/.test(chat), 'chat reconnects on return');
    assert.ok(/if \(open && away < CHAT_STALE_AFTER_MS\) return;/.test(chat), 'a socket open after a short absence is kept');
    // 12-13 (@savita: eight pauses in 25 minutes, nothing said whether she left or the camera failed): the resume says
    // what became of the camera, the server hears it with the time away, and the streamer is told twice at most.
    h = harness({ track: { readyState: 'ended', enabled: true, getSettings: () => ({ deviceId: 'cam-back' }) }, frames: false });
    assert.strictEqual(await h.run(14000), 'reopened');
    h = harness({ track: { readyState: 'live', enabled: true, getSettings: () => ({}) }, frames: true });
    assert.strictEqual(await h.run(5000), 'ok');
    h = harness({ track: { readyState: 'live', enabled: false, getSettings: () => ({}) }, frames: false });
    assert.strictEqual(await h.run(5000), 'off');
    h = harness({ track: { readyState: 'ended', enabled: true, getSettings: () => ({}) }, frames: false, switchFails: true });
    assert.strictEqual(await h.run(5000), 'recovery');
    // 12-13 (stream 3337, Android 10 / Chrome 138 on mobile data, 127 s away while the phone changed networks): the stream
    // came back with no camera track at all and went on with sound only. Live, that restarts the media.
    h = harness({ track: undefined, frames: false });
    h.ss._lastRecoveryCompletedAt = Date.now();
    assert.strictEqual(await h.run(127000), 'missing');
    assert.deepStrictEqual(h.calls.recovery, ['camera missing after away']);
    assert.strictEqual(h.ss._lastRecoveryCompletedAt, 0, 'the cooldown does not hold it back');
    h = harness({ track: undefined, frames: false, streaming: false });
    assert.strictEqual(await h.run(127000), 'none', 'the preview has nothing to restart');
    assert.deepStrictEqual(h.calls.recovery, []);
    h = harness({ track: undefined, frames: false, micOnly: true });
    assert.strictEqual(await h.run(127000), 'none', 'a sound-only stream has no camera to miss');
    assert.deepStrictEqual(h.calls.recovery, []);
    {
        const posted = [], toasts = [];
        const ss = {};
        const env = {
            isStreaming: () => true, getActiveStreamState: () => ss, broadcastState: { activeStreamId: 3335 },
            fetch: (url, o) => { posted.push([url, JSON.parse(o.body)]); return Promise.resolve({}); },
            localStorage: { getItem: () => 't' }, navigator: { userAgent: 'Android' },
            _goLiveDiag: () => ({ net: { type: '4g' } }), toast: (m) => toasts.push(m),
        };
        const constant = src.match(/const BC_AWAY_NOTICES = \d+;/)[0];
        const report = new Function(...Object.keys(env), `${constant}\n${fn('_bcAwayReport')}\nreturn _bcAwayReport;`)(...Object.values(env));
        report(800, 'reopened');
        assert.deepStrictEqual(posted, [], 'a glance away under two seconds is not reported');
        report(14200, 'reopened'); report(9000, 'ok'); report(6000, 'recovery'); report(7000, 'reopened');
        assert.deepStrictEqual(posted.map(([u, b]) => [u, b.kind, b.stream_id, b.away_ms, b.camera_state, b.net.type]),
            [['/api/streams/diag-log', 'away', 3335, 14200, 'reopened', '4g'], ['/api/streams/diag-log', 'away', 3335, 9000, 'ok', '4g'],
             ['/api/streams/diag-log', 'away', 3335, 6000, 'recovery', '4g'], ['/api/streams/diag-log', 'away', 3335, 7000, 'reopened', '4g']]);
        assert.strictEqual(toasts.length, 2, 'told twice a stream at most, only when the camera had stopped');
        assert.ok(/another app for 14 s/.test(toasts[0]) && /Camera paused/.test(toasts[0]), toasts[0]);
        assert.ok(/\.then\(\(camera\) => _bcAwayReport\(away, camera\)\)/.test(src), 'the return reports after the resume');
        const routes = fs.readFileSync(path.join(__dirname, '..', 'server', 'streaming', 'routes.js'), 'utf8');
        assert.ok(/b\.kind === 'away' \? `away s=\$\{Math\.round/.test(routes), 'the server logs the time away and the camera');
        // What the camera did while live (12-14, studio-freeze-heal): its event, the track and the detail, on one line.
        assert.ok(/b\.kind === 'cam' \? `cam ev=\$\{clip\(String\(b\.event/.test(routes) && /track=\$\{json\(b\.track, 200\)\}/.test(routes), 'the server logs kind cam');
    }
    console.log('broadcast resume: all checks passed');
})().catch((e) => { console.error(e); process.exit(1); });
