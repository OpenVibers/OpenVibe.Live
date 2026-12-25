/**
 * RobotStreamer audio is judged on its own, not on the video (the owner, 11-30: silence or failed destination audio
 * must not be called healthy just because the video works).
 *
 * Drives the relay's real per-packet audio step (sendAudio) with real werift RTP packets that carry the audio-level
 * extension, reads the verdict through the relay's real status(), and renders it with the dashboard's own
 * rsDetailLine()/rsBadgeFor() taken from public/js/broadcast.js. The clock is moved by hand.
 *
 *   node test/rs-audio-watch.test.js
 */
'use strict';
const assert = require('assert');
const fs = require('fs');
const path = require('path');
process.env.NODE_ENV = 'test';
console.log = () => {};
console.warn = () => {};

const relay = require('../server/integrations/rs-passthrough-relay');
const watch = require('../server/integrations/rs-audio-watch');
const { RtpPacket, RtpHeader } = require('werift');
const { sendAudio } = relay._internals;
const out = (...a) => process.stdout.write(a.join(' ') + '\n');

// ── The dashboard's own functions, from the browser file ──
const bc = fs.readFileSync(path.join(__dirname, '..', 'public/js/broadcast.js'), 'utf8');
function extract(name) {
    const m = new RegExp(`function ${name}\\(`).exec(bc);
    assert.ok(m, `${name}() must exist`);
    let i = bc.indexOf('{', m.index), depth = 0;
    for (; i < bc.length; i++) {
        if (bc[i] === '{') depth++;
        else if (bc[i] === '}' && --depth === 0) return bc.slice(m.index, i + 1);
    }
    throw new Error(`unbalanced ${name}`);
}
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
// eslint-disable-next-line no-new-func
const ui = new Function('esc', `${extract('fmtUptime')}\n${extract('rsNoSound')}\n${extract('rsDetailLine')}\n${extract('rsBadgeFor')}\nreturn { rsDetailLine, rsBadgeFor };`)(esc);
const LIVE_FALLBACK = { cls: 'fallback', text: 'Idle' };
// The RS panel's own live label (the twin of the badge) must ask the same question.
assert.ok(/html \+= rsNoSound\(rsSrv\)\s*\? `[^`]*Live on RobotStreamer, no sound/.test(bc), 'the RS panel says "no sound" through rsNoSound() too');

const LEVEL_ID = 10;
let seq = 100;
/** A real Opus RTP packet as our SFU's plain consumer sends it: through werift's own serializer and parser. */
function packet(level) {
    const h = new RtpHeader({ ssrc: 5555, payloadType: 111, sequenceNumber: seq++, timestamp: seq * 960, marker: false });
    if (level != null) { h.extension = true; h.extensionProfile = 0xBEDE; h.extensions = [{ id: LEVEL_ID, payload: Buffer.from([level]) }]; }
    return RtpPacket.deSerialize(new RtpPacket(h, Buffer.from([0xf8, 0xff, 0xfe])).serialize());
}

const T0 = 1_000_000;
const STREAM = 7777;
/** A live relay session whose run has an audio watch, as _run leaves it. */
function liveSession(hasAudio) {
    const w = watch.createAudioWatch(hasAudio, T0);
    relay.sessions.set(STREAM, {
        streamId: STREAM, robotId: 'r-9', stopped: false, state: 'live', liveAt: T0, firstStartedAt: T0, restarts: 0,
        stats: { hasAudio, aOut: 0, vOut: 0, audio: w }, rs: null,
    });
    return w;
}
/** status() at a moved clock. */
function statusAt(now) {
    const real = Date.now;
    Date.now = () => now;
    try { return relay.status(STREAM); } finally { Date.now = real; }
}

(async () => {
    // 0. The extension id comes from the consumer's negotiated header extensions; none means level unknown.
    assert.strictEqual(watch.levelExtId([{ uri: 'urn:ietf:params:rtp-hdrext:sdes:mid', id: 1 }, { uri: 'urn:ietf:params:rtp-hdrext:ssrc-audio-level', id: LEVEL_ID }]), LEVEL_ID);
    assert.strictEqual(watch.levelExtId(undefined), null);

    // 1. Sound flows: the packet goes to RS with our extensions stripped and RS's payload type, and reads healthy.
    let w = liveSession(true);
    const written = [];
    const track = { writeRtp: (p) => written.push(p) };
    let t = T0;
    assert.strictEqual(statusAt(t + 1000).audio.state, 'waiting', 'no verdict in the first moments of a run');
    for (; t < T0 + 3000; t += 20) sendAudio(w, track, packet(40), LEVEL_ID, 100, t);
    assert.strictEqual(written.length, 150);
    assert.strictEqual(written[0].header.payloadType, 100, 'sent as the payload type RS was told');
    assert.deepStrictEqual(written[0].header.extensions, [], "our SFU's extension ids never reach RS");
    let st = statusAt(t);
    assert.strictEqual(st.audio.state, 'flowing');
    assert.strictEqual(st.audio.ok, true);
    assert.strictEqual(st.audio.level_known, true);
    assert.strictEqual(ui.rsBadgeFor(st, LIVE_FALLBACK).text, 'Live');
    assert.ok(!/bc-restream-warn/.test(ui.rsDetailLine(st)), 'nothing to warn about');
    out('OK 1: sound flowing to RobotStreamer reads Live');

    // 2. Ordinary silence (a muted or dead mic: level 127) keeps the video and the packets going, but is not healthy.
    const silentFrom = t;
    for (; t < silentFrom + 29000; t += 20) sendAudio(w, track, packet(127), LEVEL_ID, 100, t);
    assert.strictEqual(statusAt(t).audio.state, 'flowing', 'under half a minute of quiet is just a pause');
    for (; t < silentFrom + 32000; t += 20) sendAudio(w, track, packet(127), LEVEL_ID, 100, t);
    st = statusAt(t);
    assert.strictEqual(st.audio.state, 'silent');
    assert.strictEqual(st.audio.ok, false);
    assert.ok(st.audio.quiet_ms >= 30000, `quiet for ${st.audio.quiet_ms}ms`);
    assert.strictEqual(ui.rsBadgeFor(st, LIVE_FALLBACK).text, 'Live, no sound', 'the badge does not say plain Live');
    assert.ok(/bc-restream-warn">RobotStreamer gets only silence \(\d+s\)\. Check your microphone\./.test(ui.rsDetailLine(st)), ui.rsDetailLine(st));
    sendAudio(w, track, packet(30), LEVEL_ID, 100, t += 20);
    assert.strictEqual(statusAt(t).audio.state, 'flowing', 'one loud packet ends the silence');
    out('OK 2: thirty seconds of silence reads "Live, no sound", and sound brings Live back');

    // 3. Level unknown (a source that sends no audio-level extension): never claims silence it cannot see.
    w = liveSession(true);
    for (t = T0; t < T0 + 60000; t += 20) sendAudio(w, track, packet(127), null, 100, t);
    st = statusAt(t);
    assert.strictEqual(st.audio.state, 'flowing');
    assert.strictEqual(st.audio.level_known, false);
    out('OK 3: without levels the watch says flowing, level unknown');

    // 3b. Levels stop mid-run (a reconnect to a source that sends no audio-level extension, while the negotiated
    // extension id stays): the sound that follows is unknown, not silence, however long it goes on.
    w = liveSession(true);
    for (t = T0; t < T0 + 3000; t += 20) sendAudio(w, track, packet(30), LEVEL_ID, 100, t);
    for (; t < T0 + 43000; t += 20) sendAudio(w, track, packet(null), LEVEL_ID, 100, t);
    st = statusAt(t);
    assert.strictEqual(st.audio.state, 'flowing', `sound without levels is not silence: ${JSON.stringify(st.audio)}`);
    assert.strictEqual(st.audio.level_known, false);
    // and when levels come back, the half minute of silence counts from then
    for (const end = t + 29000; t < end; t += 20) sendAudio(w, track, packet(127), LEVEL_ID, 100, t);
    assert.strictEqual(statusAt(t).audio.state, 'flowing');
    for (const end = t + 2000; t < end; t += 20) sendAudio(w, track, packet(127), LEVEL_ID, 100, t);
    assert.strictEqual(statusAt(t).audio.state, 'silent');
    out('OK 3b: levels that stop mid-run make the level unknown, not silent');

    // 4. The source stops sending audio while the video goes on: stalled, with how long.
    w = liveSession(true);
    for (t = T0; t < T0 + 2000; t += 20) sendAudio(w, track, packet(40), LEVEL_ID, 100, t);
    assert.strictEqual(statusAt(t + 4000).audio.state, 'flowing', 'a 4 s gap is a hiccup');
    st = statusAt(t + 12000);
    assert.strictEqual(st.audio.state, 'stalled');
    assert.strictEqual(st.audio.ok, false);
    assert.ok(/No sound from your source for 12s\./.test(ui.rsDetailLine(st)), ui.rsDetailLine(st));
    assert.strictEqual(ui.rsBadgeFor(st, LIVE_FALLBACK).text, 'Live, no sound');
    out('OK 4: a source whose audio stopped reads stalled');

    // 5. Audio arrives but every send to RS throws: failing, not flowing, and the error still reaches the caller.
    w = liveSession(true);
    const broken = { writeRtp: () => { throw new Error('track closed'); } };
    for (t = T0; t < T0 + 8000; t += 20) assert.throws(() => sendAudio(w, broken, packet(40), LEVEL_ID, 100, t), /track closed/);
    st = statusAt(t);
    assert.strictEqual(st.audio.state, 'failing');
    assert.ok(/Sound isn't reaching RobotStreamer/.test(st.audio.note));
    assert.strictEqual(w.errors, 400);
    out('OK 5: a send that throws reads failing');

    // 6. RobotStreamer took no audio producer for this run: the packets go nowhere, so it is failing from the start.
    w = liveSession(true);
    w.refused = true;
    for (t = T0; t < T0 + 1000; t += 20) sendAudio(w, track, packet(40), LEVEL_ID, 100, t);
    assert.strictEqual(statusAt(t).audio.state, 'failing');
    out('OK 6: no audio producer on RobotStreamer reads failing');

    // 6b. A late packet from the run before a restart lands on that run's watch, never on the new run's.
    const old = w;
    w = liveSession(true);
    sendAudio(old, track, packet(40), LEVEL_ID, 100, T0 + 500);
    assert.strictEqual(statusAt(T0 + 6000).audio.state, 'stalled', "the old run's packet does not make the new run look healthy");

    // 7. A video-only source keeps the old line; a run that isn't live, or a session from before this change, has no verdict.
    liveSession(false);
    st = statusAt(T0 + 60000);
    assert.strictEqual(st.audio.state, 'none');
    assert.ok(/no sound reaching RobotStreamer/.test(ui.rsDetailLine(st)));
    relay.sessions.get(STREAM).state = 'restarting';
    assert.strictEqual(statusAt(T0 + 60000).audio, null, 'no audio verdict for a run that is not live');
    relay.sessions.set(STREAM, { streamId: STREAM, state: 'live', liveAt: T0, stats: null, rs: null });
    st = statusAt(T0 + 60000);
    assert.strictEqual(st.audio, null, 'a session without a watch has no verdict');
    assert.strictEqual(ui.rsBadgeFor(st, LIVE_FALLBACK).text, 'Live');
    // An older server's answer (no audio field) renders as before.
    assert.ok(/no sound reaching RobotStreamer/.test(ui.rsDetailLine({ state: 'live', uptime_ms: 1000, has_audio: false })));
    relay.sessions.delete(STREAM);
    assert.strictEqual(relay.status(STREAM), null, 'a stopped relay has no status');
    out('OK 7: video-only, not live, and older sessions');

    out('rs-audio-watch: all passed');
    process.exit(0);   // werift keeps handles open
})().catch((err) => { process.stderr.write(String(err && err.stack || err) + '\n'); process.exit(1); });
