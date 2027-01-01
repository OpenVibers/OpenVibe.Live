'use strict';
/**
 * After a RobotStreamer passthrough ends for good: does RobotStreamer show the robot offline?
 *
 * RobotStreamer has no "offline" call. A robot is online while a broadcaster produces in its room; its server moves
 * `last_online` every 30 s and turns the robot offline about two minutes after the last tick. Now and then it loses a
 * sign-off (measured 12-31: thirteen hours "online" with nobody in the room), and the only cure is to look and to sign
 * off again the way its own page does: join as the robot's broadcaster, produce video and sound, close the line, then the
 * video connection. The ticking stops then.
 *
 * So, 2.5 minutes after an end, one look at the robot's page (robot_page_load, about 870 KB, through rs-outbound-cap):
 * offline → done. Still online and ticking past our end → join the room as a viewer for five seconds: a newConsumer
 * means somebody really sends there (another program) → left alone for good. Nobody → sign off again and look again
 * later, at most six times with growing waits. Never while a passthrough of this robot runs, starts or is wanted by a
 * live slot: a go-live ends the check at once (cancel), also between join and close. The end is kept on the slot's
 * RobotStreamer row (passthrough_ended_at) so a restart of Live looks again (resume). Off in a drill; in tests only
 * against a fake RobotStreamer (RS_API_TEST_ORIGIN) and a fake SFU on 127.0.0.1.
 */
const crypto = require('node:crypto');
const outboundCap = require('./rs-outbound-cap');

const times = {
    firstMs: 150000,    // the first look after an end: RobotStreamer turns a robot offline ~2 min after its last tick
    again: [150000, 300000, 600000, 1200000, 2400000, 2400000],   // the next look, growing with each try
    maxTries: 6,        // sign-offs again at most
    tickMs: 60000,      // last_online newer than our end by more than this: RobotStreamer still ticks
    goneMs: 90000,      // no tick for this long (they come every 30 s): a robot its page no longer lists is offline
    viewMs: 5000,       // the viewer look
    holdMs: 10000,      // joined as the broadcaster this long, then closed
    recentMs: 24 * 60 * 60 * 1000,
};
const STILL = 'RobotStreamer still shows you live. Signing off again.';
const GAVE_UP = 'RobotStreamer still shows you live. Signing off again did not help.';

const jobs = new Map();    // robot id → the check in progress
const notes = new Map();   // user id → { text, robotId }: what the streamer's RobotStreamer row says
const writes = new Set();  // the end's writes to the slot's row on their way (settled() waits for them)

const log = (robotId, line) => console.log(`[RS Sign-off ${robotId}]`, line);
const relayParts = () => require('./rs-passthrough-relay')._internals;

function enabled() {
    if (require('../drill').enabled) return false;
    return process.env.NODE_ENV !== 'test' || !!process.env.RS_API_TEST_ORIGIN;
}

/** { online, lastOnline (ms) } for this robot from its page data; online null when the page does not say. */
function robotState(page, robotId) {
    let entry = null;
    for (const owner of Array.isArray(page?.robots) ? page.robots : []) {
        for (const r of Array.isArray(owner?.robots) ? owner.robots : []) if (String(r?.robot_id) === String(robotId)) entry = r;
    }
    const t = page?.title_data && String(page.title_data.robot_id ?? robotId) === String(robotId) ? page.title_data : null;
    const status = entry?.status ?? t?.status ?? null;
    return { online: status == null ? null : String(status).toLowerCase() === 'online', lastOnline: toMs(entry?.last_online ?? t?.last_online ?? page?.last_online) };
}
function toMs(v) {
    if (v == null || v === '') return null;
    if (/^\d+(\.\d+)?$/.test(String(v))) { const n = Number(v); return Math.round(n < 1e11 ? n * 1000 : n > 1e14 ? n / 1000 : n); }   // seconds, milliseconds or microseconds
    const s = String(v);
    const ms = Date.parse(/^\d{4}-\d\d-\d\d[ T]\d\d:\d\d(:\d\d(\.\d+)?)?$/.test(s) ? `${s.replace(' ', 'T')}Z` : s);
    return Number.isFinite(ms) ? ms : null;
}

/** The robot's line to RobotStreamer's video server, open; under NODE_ENV=test only to 127.0.0.1. */
async function openLine(job, sfu) {
    if (!sfu?.host || !sfu?.port) throw new Error('robot_page_load named no video server');
    if (process.env.NODE_ENV === 'test' && sfu.host !== '127.0.0.1') throw new Error('tests reach only a fake SFU on 127.0.0.1');
    const url = new URL(`wss://${sfu.host}:${sfu.port}/`);
    url.searchParams.set('roomId', job.robotId);
    url.searchParams.set('peerId', `p:${crypto.randomBytes(3).toString('hex')}`);
    const peer = new (relayParts().ProtooPeer)(url.toString(), job.robotId, null, job.token);
    job.peer = peer;
    await peer.connect();
    return peer;
}

/** Join as a viewer for viewMs: true when RobotStreamer hands us somebody's media (a real sender). */
async function someoneSends(job, sfu) {
    if (job.cancelled) return false;
    const peer = await openLine(job, sfu);
    let seen = false;
    peer.onRequest = (msg) => { if (msg.method === 'newConsumer') seen = true; };
    try {
        const caps = await peer.request('getRouterRtpCapabilities');
        await peer.request('createWebRtcTransport', { producing: false, consuming: true });
        await peer.request('join', { displayName: 'OpenVibe.Live', device: { flag: 'openvibe-look', name: 'node', version: '1' }, rtpCapabilities: caps });
        await sleep(job, times.viewMs);
    } finally { await relayParts().closeInOrder(peer, null); job.peer = null; }
    return seen;
}

/** Sign off again: join as the robot's broadcaster, produce video and sound, hold, close the line, then the video. */
async function signOffAgain(job, sfu) {
    if (job.cancelled) return;
    const { parseOffer, buildAnswer, buildProduceParams, closeInOrder } = relayParts();
    const { RTCPeerConnection, MediaStreamTrack, useVP8, useOPUS } = require('werift');
    const peer = await openLine(job, sfu);
    const pc = job.pc = new RTCPeerConnection({ codecs: { video: [useVP8({ payloadType: 101 })], audio: [useOPUS({ payloadType: 100 })] } });
    try {
        const caps = await peer.request('getRouterRtpCapabilities');
        const transport = await peer.request('createWebRtcTransport', { producing: true, consuming: false, streamkey: job.token });
        for (const kind of ['video', 'audio']) pc.addTransceiver(new MediaStreamTrack({ kind }), { direction: 'sendonly' });
        await pc.setLocalDescription(await pc.createOffer());
        const offer = parseOffer(pc.localDescription.sdp);
        await pc.setRemoteDescription({ type: 'answer', sdp: buildAnswer(transport, offer) });
        const [algorithm, value] = offer.fingerprint.split(' ');
        await peer.request('connectWebRtcTransport', { transportId: transport.id, dtlsParameters: { role: 'client', fingerprints: [{ algorithm, value }] } });
        await peer.request('join', { displayName: 'OpenVibe.Live', device: { flag: 'openvibe-relay', name: 'werift', version: '1' }, rtpCapabilities: caps, token: job.token });
        for (const md of offer.media) {
            if (job.cancelled) break;
            await peer.request('produce', { transportId: transport.id, kind: md.kind, rtpParameters: buildProduceParams(md), appData: { source: 'openvibe-passthrough' } });
        }
        await sleep(job, times.holdMs);
    } finally { await closeInOrder(peer, pc); job.peer = job.pc = null; }
}

function sleep(job, ms) {
    return new Promise((resolve) => { job.wake = resolve; job.timer = setTimeout(resolve, ms); job.timer.unref?.(); });
}

/** Is this robot's passthrough running, starting, or wanted by a live slot? true ends the check; null: no answer now. */
async function busy(robotId) {
    const relay = require('./rs-passthrough-relay');
    for (const s of relay.sessions.values()) if (String(s.robotId) === String(robotId)) return true;
    try { return !!(await require('../db/database').robotStreamerRobotWanted(robotId)); } catch { return null; }
}

function setNote(job, text) {
    if (!job.userId) return;
    if (text) notes.set(String(job.userId), { text, robotId: job.robotId }); else notes.delete(String(job.userId));
}

/** A write of the end to the slot's row, kept until it is done: the shutdown waits for it before the database closes. */
function keep(write) {
    let p;
    try { p = Promise.resolve(write()).catch(() => {}); } catch { return Promise.resolve(); }
    writes.add(p);
    p.finally(() => writes.delete(p));
    return p;
}
/** The end of a passthrough on its slot's row (also from rs-passthrough-relay stopAll(): the next Live looks). */
function markEnded(integrationId, atMs) {
    return keep(() => require('../db/database').markRobotStreamerEnded(integrationId, atMs));
}
/** Resolves once every end write begun so far is done (or failed): called before the database closes. */
function settled() { return Promise.all([...writes]).then(() => {}); }

/** Done with this end: nothing more to look at after a restart either (a newer end stays on the row). */
async function finish(job, note = null) {
    if (jobs.get(job.robotId) === job) jobs.delete(job.robotId);
    setNote(job, note);
    if (job.integrationId) await keep(() => require('../db/database').clearRobotStreamerEnded(job.integrationId, job.endedAt));
}
/** Ended by a go-live (or by this robot being wanted again): its end stays on the row, the new passthrough's end follows. */
function drop(job) { if (jobs.get(job.robotId) === job) jobs.delete(job.robotId); setNote(job, null); }

const againMs = (n) => times.again[Math.min(n, times.again.length - 1)];

/**
 * One look. 'offline' or 'sender': done. 'signed': signed off again, look later. 'later': no answer to act on.
 * 'capacity': the outbound bucket is full (no try). 'cancelled': a go-live. 'gave-up': six sign-offs did not help.
 */
async function look(job) {
    let page;
    try {
        outboundCap.take();
        page = await relayParts().postJson('api.robotstreamer.com', '/v1/robot_page_load',
            { token: job.token, robot_id: job.robotId, referrer: `https://robotstreamer.com/robot/${job.robotId}` });
    } catch (err) {
        if (err.code === outboundCap.CODE) { job.wait = err.retryAfter * 1000; return 'capacity'; }
        log(job.robotId, `page look failed: ${relayParts().rsText(err.message, job.token)}`);
        return 'later';
    }
    if (job.cancelled) return 'cancelled';
    const { online, lastOnline } = robotState(page, job.robotId);
    if (online === false) {
        if (job.tries) log(job.robotId, `offline on RobotStreamer after ${job.tries} sign-off(s) again`);
        return 'offline';
    }
    if (!lastOnline) return 'later';
    // No tick for a while: it is off, or about to be. The list names who is on air and who was lately, so a robot missing
    // from it says nothing (measured 12-31: an offline robot is often in no list at all); its ticks do.
    if (Date.now() - lastOnline > times.goneMs) return online === null ? 'offline' : 'later';
    if (lastOnline - job.endedAt <= times.tickMs) return 'later';
    const sends = await someoneSends(job, page.rtc_sfu);
    if (job.cancelled) return 'cancelled';
    if (sends) { log(job.robotId, 'somebody else sends to this robot: left alone'); return 'sender'; }
    const wanted = await busy(job.robotId);
    if (wanted || job.cancelled) return 'cancelled';
    if (wanted === null) return 'later';   // the database gave no answer: no go-live is known, so the check goes on
    if (job.tries >= times.maxTries) return 'gave-up';
    job.tries++;
    setNote(job, STILL);
    log(job.robotId, `still online with nobody in the room: signing off again (${job.tries}/${times.maxTries})`);
    await signOffAgain(job, page.rtc_sfu);
    return 'signed';
}

async function run(job) {
    for (;;) {
        await sleep(job, job.wait);
        if (job.cancelled) return;
        const wanted = await busy(job.robotId);
        if (job.cancelled) return;
        if (wanted) return drop(job);
        let step = 'later';
        if (wanted === false) {
            try { step = await look(job); } catch (err) {
                if (job.cancelled) return;
                log(job.robotId, `look failed: ${relayParts().rsText(err.message, job.token)}`);
            }
        }
        if (job.cancelled || step === 'cancelled') return drop(job);
        if (step === 'offline' || step === 'sender') return finish(job);
        if (step === 'gave-up' || (step === 'later' && ++job.misses > times.maxTries)) {
            // Never seen ticking after our end: nothing was wrong that we know of, so the streamer is told nothing.
            log(job.robotId, job.tries ? `RobotStreamer still shows this robot online after ${job.tries} sign-off(s) again: giving up` : 'no clear answer from RobotStreamer: not asked again');
            return finish(job, job.tries ? GAVE_UP : null);
        }
        if (step !== 'capacity') job.wait = againMs(job.tries + job.misses - 1);
    }
}

/** Start the check for one end (replaces one running for the robot). `endedAt` in ms; the first look waits `wait`. */
function start({ robotId, token, integrationId = null, userId = null, endedAt = Date.now(), wait = times.firstMs }) {
    if (!enabled() || !robotId || !token) return null;
    cancel(robotId);
    const job = { robotId: String(robotId), token, integrationId, userId, endedAt, wait, tries: 0, misses: 0, cancelled: false };
    jobs.set(job.robotId, job);
    job.done = run(job).catch((err) => { log(job.robotId, `check error: ${relayParts().rsText(err.message, token)}`); drop(job); });
    return job;
}

/** A passthrough ended for good (rs-passthrough-relay stop()): kept on its row, then looked at. */
function ended(session) {
    if (!enabled() || !session.robotId || !session.token) return null;
    const endedAt = Date.now();
    if (session.integrationId) markEnded(session.integrationId, endedAt);
    return start({ ...session, endedAt });
}

/** A go-live for this robot: the check ends now, its line and video connection closed. */
function cancel(robotId) {
    if (robotId == null) return;
    for (const [user, note] of notes) if (note.robotId === String(robotId)) notes.delete(user);   // also a given-up one
    const job = jobs.get(String(robotId));
    if (!job) return;
    job.cancelled = true;
    jobs.delete(job.robotId);
    clearTimeout(job.timer);
    job.wake?.();
    if (job.peer || job.pc) relayParts().closeInOrder(job.peer, job.pc);
    setNote(job, null);
}

/** After a start of Live: every end of the last 24 hours that was not confirmed offline is looked at again. */
async function resume() {
    if (!enabled()) return 0;
    const now = Date.now();
    const rows = await require('../db/database').listRobotStreamerEndedSince(now - times.recentMs);
    for (const r of rows) {
        const endedAt = Number(r.passthrough_ended_at);
        start({ robotId: r.robot_id, token: r.token, integrationId: r.id, userId: r.user_id, endedAt, wait: Math.max(0, endedAt + times.firstMs - now) });
    }
    return rows.length;
}

/** What the streamer's RobotStreamer row says, or null. */
function noteFor(userId) { return notes.get(String(userId))?.text || null; }

/** Is an end of this user's still being looked at? Their page asks on for that long: a note may come late. */
function pendingFor(userId) { return [...jobs.values()].some((j) => j.userId != null && String(j.userId) === String(userId)); }

module.exports = { start, ended, cancel, resume, markEnded, settled, noteFor, pendingFor, robotState, times, jobs, notes, STILL, GAVE_UP };
