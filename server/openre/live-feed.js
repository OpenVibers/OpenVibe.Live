'use strict';
/**
 * Live's one feed to OpenRestream (the one-system plan, step 4; OpenRestream's half is POST /api/v1/live-feeds).
 * A WebRTC stream on the media plane whose owner restreams through OpenRestream (restream-by.js) is handed over
 * once: one plain RTP consumer per kind, on the plane, sending to the ports OpenRestream answered. Live starts no
 * FFmpeg for it: every destination, encoder, retry and health is OpenRestream's. While no destination is on there,
 * OpenRestream answers 409 openre.feed_no_destination and nothing is sent.
 *
 *   start(id)  'fed' | 'none' (no destination on) | 'waiting' (the studio was asked to produce, or a retry is due)
 *              | 'busy' (fed or starting already) | 'error' | null: this stream cannot be handed over (not WebRTC,
 *              not on a plane that carries plain RTP, no slot, no subject); the caller restreams it as before.
 *   stop(id)   the consumers close and the session there ends.
 *   move(id)   a new OpenRestream worker took the feed (PUT /internal/openre/feeds/:id): its session was made with
 *              the old consumers' RTP parameters and new consumers get new SSRCs, so the feed is announced again.
 * A Live restart: the consumers' transports are tagged `appData.openreFeed` (the stream, the session, the kinds), so the
 * plane keeps them and the next Live takes them back (adopt(), from webrtc-sfu.js _adoptPlane): the RTP never stops
 * and no platform reconnects. A feed the plane did not carry whole is announced again by the boot's resume, and a 200
 * (a session OpenRestream kept from before, with parameters that are not these) is ended first.
 *
 * A stream that came in by RTMP (OBS) or JSMPEG has no plain RTP: it is announced as { source: { kind, url } }, the
 * loopback address restream-manager.js reads it from today (the HTTP-FLV of the RTMP server, the JSMPEG relay's
 * MPEG-TS), and OpenRestream reads it from there. The url holds the stream key: it is never logged or listed. When
 * OpenRestream does not take one (404 openre.feed_source_off, 400 openre.feed_source_refused, or an OpenRestream from
 * before sources), start() answers null and Live restreams the stream itself, as before; only the log says so. A Live
 * restart keeps the same session: the HTTP-FLV address stays the same and OpenRestream asks it again until it sends,
 * so its 200 is kept. A JSMPEG relay may open another port after a restart, so that 200 is ended and announced anew.
 * A refusal that comes on a retry (after a 5xx) starts Live's restreams from here, since nobody waits for that answer,
 * and the stream is not offered there again until it ends.
 *
 * Before a feed is announced (begin(), never on a retry or a new worker), the places linked to an account that start
 * with it get a fresh key from their platform and YouTube its broadcast (linked-ingest.js), as Live's own restreams do.
 *
 * whenFed(id, key, fn): a Start pressed while the feed waits (the studio's first producer, a retry) runs once the feed
 * is up; forget(key) drops it (the destination was stopped meanwhile), and the end of the stream drops them all.
 *
 * The stream that never drops (LIVE_OPENRE_HOLD, off by default; OpenRestream's OPENRE_HOLD): release(id) is a stream
 * that was lost, not ended (an OBS socket gone without a goodbye, a stall Live gives up on, a Live restart). Its
 * session there is not ended: OpenRestream shows the places a "Back in a moment" card for the person's own minutes and
 * ends it by itself when nobody comes back. Live keeps it as held, by stream: a come-back announces the same slot and
 * kind again, under the same Live stream or a new one, and OpenRestream goes on in that session (201 resumed). Live
 * ends a held session when the stream is ended after all (End, staff: stop(id)), when the person goes live with
 * another slot or kind (begin), when they press Stop on one of its places, or End now in the Restream tab (endHeld).
 * Only an RTMP feed is held so far; any other is ended on a loss, as before.
 *
 * OBS through OpenRestream's RTMP door (LIVE_RTMP_DOOR, server/streaming/rtmp-door.js; OpenRestream's
 * OPENRE_RTMP_DOOR_PLACES): the door's own session feeds the stream's places from OBS, and Live's copy of the stream is
 * not announced there. Before announcing a door stream Live looks for that session; found, it is the feed's session
 * (nothing announced, no place gets a fresh key: after a restart of Live the places are live already). Not found, the
 * stream is announced as any OBS stream (the door's places may be off there); `409 openre.feed_in_door` is final: no
 * retry, one log line, and Live looks for the door's session a few times (it starts at the door worker's next beat).
 * The Restream tab, a Start and a Stop then read and act on that session, as on Live's own. Live never ends or holds a
 * door session: OBS leaving, or Live ending the stream at the door (rtmp-door.js endStream), ends it there. Two
 * exceptions, both while OBS stays connected: the way back to Live's own restreaming (move.js look, leaveDoor()) ends
 * the door's session there (its places only) and lets Live restream the stream once it has ended, never beside it; and
 * a door session ended there (openre.session.ended or failed, mirror.js: sessionEnded()) is forgotten, so nothing reads
 * its places any more.
 */
const db = require('../db/database');
const client = require('./openre-client');

const feeds = new Map();   // Live stream id → { streamId, roomId, slotId, subject, state, sessionId, transports, … }
const settings = { retryMs: 5000, retries: 5, audioWaitMs: 3000, sfu: null, heldMs: 61 * 60000, doorLookMs: 1000, doorLooks: 30 };   // tests shorten these
const sfu = () => settings.sfu || require('../streaming/webrtc-sfu');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const current = (feed) => feeds.get(feed.streamId) === feed;
const SOURCES = { rtmp: 'flv', jsmpeg: 'mpegts' };   // how the stream came to Live → what OpenRestream reads
// Answers that say OpenRestream takes no feed from an address: Live restreams the stream itself.
const refusesSource = (err) => err.code === 'openre.feed_source_off' || err.code === 'openre.feed_source_refused'
    || (err.status === 400 && err.code === 'openre.invalid_request');

// Starts asked for while the feed was not up yet: Live stream id → Map of key → fn, run once it is fed.
const pending = new Map();
function whenFed(streamId, key, fn) {
    const id = Number(streamId);
    if (!pending.has(id)) pending.set(id, new Map());
    pending.get(id).set(key, fn);
}
function forget(key) {
    for (const [id, m] of pending) if (m.delete(key) && !m.size) pending.delete(id);
}
function runPending(id) {
    const m = pending.get(id);
    pending.delete(id);
    for (const [key, fn] of m || []) {
        Promise.resolve().then(fn).catch((err) => console.warn(`[OpenRe.Stream] stream ${id}: a Start pressed while the feed waited (${key}) failed: ${err.message}`));
    }
}

/**
 * Where Live serves an RTMP or JSMPEG stream on loopback ({ kind, url }; the url holds the key), 'later' while OBS is
 * not connected (a Live restart: its reconnect's publish starts the feed again, with the key it really uses), or null.
 */
async function sourceOf(stream) {
    const kind = SOURCES[stream.protocol];
    if (kind === 'flv') {
        let key = null;
        // `door`: OBS came through OpenRestream's door (rtmp-server.js keeps the door's entry with the publisher).
        let door = false;
        for (const [k, info] of require('../streaming/rtmp-server').activeStreams || []) if (Number(info.streamId) === Number(stream.id)) { key = k; door = !!info.door; }
        return key ? { kind, key, door, url: `http://127.0.0.1:${require('../config').rtmp.port + 8000}/live/${key}.flv` } : 'later';
    }
    if (kind === 'mpegts') {
        const relay = require('../streaming/jsmpeg-relay');
        const user = stream.managed_stream_key ? null : await db.getUserById(stream.user_id);
        const key = stream.managed_stream_key || (user && user.stream_key) || '';
        const src = relay.recordingSources(key);
        // Sound sent alone to the second port is one more url; OpenRestream reads one, so Live keeps such a stream.
        return src && !src.audioUrl ? { kind, key, url: src.url } : null;
    }
    return null;
}
const rtp = (p) => ({ mid: p.mid, codecs: p.codecs, headerExtensions: p.headerExtensions || [], encodings: p.encodings, rtcp: p.rtcp });

function closeConsumers(feed) {
    for (const t of feed.transports) sfu().closePlainConsumer(feed.roomId, t.transportId);
    feed.transports = [];
}

async function endThere(feed, sessionId, reason) {
    if (!sessionId) return;
    try { await client.endSession(sessionId, { subject: feed.subject, reason }); } catch (err) {
        console.warn(`[OpenRe.Stream] feed of stream ${feed.streamId}: ending session ${sessionId} failed: ${err.message}`);
    }
}

// Streams whose address OpenRestream refused on a retry: Live restreams them until they end.
const refused = new Set();

// Starts still looking things up (no feed yet): a stream that ends meanwhile cancels them, or its feed would be announced after it.
const looking = new Map();   // Live stream id → Set of { cancelled }

async function start(streamId) {
    const id = Number(streamId);
    const held = feeds.get(id);
    if (held) {
        const alive = held.state === 'fed' && held.transports.every((t) => sfu().hasPlainConsumer(held.roomId, t.transportId));
        if (alive || held.state === 'starting' || held.state === 'waiting') return 'busy';
        await stop(id, 'source_changed');   // its producer closed (the studio reconnected): the new one is a new session
    }
    const run = { cancelled: false };
    looking.set(id, (looking.get(id) || new Set()).add(run));
    try { return await begin(id, run); } finally {
        const runs = looking.get(id);
        if (runs) { runs.delete(run); if (!runs.size) looking.delete(id); }
    }
}

async function begin(id, run) {
    const stream = await db.getStreamById(id);
    if (!stream || !stream.is_live || !stream.managed_stream_id) return null;
    // Held for the same slot and kind: this announce goes on in it. Another slot or kind is another stream: it ends.
    for (const h of [...holds.values()]) {
        if (Number(h.userId) !== Number(stream.user_id)) continue;
        if (Number(h.slotId) !== Number(stream.managed_stream_id) || h.protocol !== stream.protocol) await endHeldQuietly(h, 'source_changed');
    }
    if (stream.protocol !== 'webrtc' && !SOURCES[stream.protocol]) return null;
    if (refused.has(id)) return null;
    const roomId = `stream-${id}`;
    const source = SOURCES[stream.protocol] ? await sourceOf(stream) : null;
    if (SOURCES[stream.protocol] ? !source : !sfu().planeCan('plain', roomId)) return null;
    const subject = await require('../auth/identity-sync').subjectOf(stream.user_id);
    if (run.cancelled) return 'busy';   // ended meanwhile: nothing is asked of the studio, and Live restreams nothing either
    if (!subject) return null;
    if (source === 'later') return 'waiting';
    if (!source && !sfu().findProducerByKind(roomId, 'video')) {
        // The studio produces into the SFU when asked; its first video producer starts this again (producer-added).
        try { require('../streaming/broadcast-server').requestSfuProduce(id); } catch { /* not connected: it will */ }
        return 'waiting';
    }
    if (run.cancelled || feeds.has(id)) return 'busy';
    const feed = { streamId: id, userId: stream.user_id, slotId: stream.managed_stream_id, roomId, subject, state: 'starting', sessionId: null, protocol: stream.protocol,
        transports: [], source, announcedUrl: null, lastError: null, attempts: 0, since: Date.now(), timer: null, door: false, looks: 0 };
    feeds.set(id, feed);
    // Through the door: its session there may feed the places already (a restart of Live). Nothing is announced then.
    if (source && source.door) {
        const sid = await doorSessionOf(feed);
        if (!current(feed)) return 'busy';
        if (sid) return doorFed(feed, sid);
    }
    // The places linked to an account get their fresh key (and YouTube its broadcast) before the feed makes them start.
    await require('./linked-ingest').beforeFeed(stream, subject);
    if (!current(feed)) return 'busy';
    return await announce(feed);
}

/** A session OpenRestream already had for this stream that this feed can keep: the same address it reads from. */
const keeps = (feed, there) => !!feed.source && there.source === feed.source.kind
    && (feed.source.kind === 'flv' || feed.announcedUrl === feed.source.url);

async function announce(feed) {
    const s = sfu();
    try {
        if (feed.source) return await announceSource(feed);
        const video = s.findProducerByKind(feed.roomId, 'video');
        if (!video) throw new Error('the stream has no video producer');
        let audio = s.findProducerByKind(feed.roomId, 'audio');
        // A studio publishes its microphone a moment after the camera; a feed cannot add a kind later.
        for (let waited = 0; !audio && waited < settings.audioWaitMs && current(feed); waited += 250) {
            await sleep(250);
            audio = s.findProducerByKind(feed.roomId, 'audio');
        }
        for (const p of [video, audio].filter(Boolean)) {
            if (!current(feed)) break;
            feed.transports.push(await s.createPlainConsumer(feed.roomId, p.id, null, null, null,
                { paused: true, appData: { openreFeed: { streamId: feed.streamId, kind: p === video ? 'video' : 'audio' } } }));
        }
        if (!current(feed)) { closeConsumers(feed); return 'busy'; }
        const body = { live_slot_id: String(feed.slotId), live_stream_id: String(feed.streamId),
            codecs: Object.fromEntries(feed.transports.map((t) => [t.kind, rtp(t.rtpParameters)])) };
        let r = await client.announceFeed(body, { subject: feed.subject });
        if (r.status === 200 && r.feed) {
            await endThere(feed, r.feed.session_id, 'feed_restarted');
            r = await client.announceFeed(body, { subject: feed.subject });
        }
        feed.sessionId = (r.feed && r.feed.session_id) || null;
        if (!current(feed)) { closeConsumers(feed); await endThere(feed, feed.sessionId, 'stream_ended'); return 'busy'; }
        for (const t of feed.transports) {
            const to = r.feed && r.feed[t.kind];
            if (!to || !to.ip || !to.port) throw new Error(`OpenRe.Stream gave no ${t.kind} port`);
            await s.connectPlainConsumer(feed.roomId, t.transportId, to.ip, to.port, to.rtcp_port);
            await s.setPlainConsumerPaused(feed.roomId, t.transportId, false);
        }
        const tag = { streamId: feed.streamId, sessionId: feed.sessionId, kinds: feed.transports.map((t) => t.kind) };
        for (const t of feed.transports) {
            s.tagPlainTransport(feed.roomId, t.transportId, { openreFeed: { ...tag, kind: t.kind } }).catch(() => { /* the plane went: nothing to carry */ });
        }
        return fed(feed, feed.transports.map((t) => t.kind).join('+'));
    } catch (err) {
        closeConsumers(feed);
        const sid = feed.sessionId;
        feed.sessionId = null;
        await endThere(feed, sid, 'feed_failed');
        if (!current(feed)) return 'busy';
        if (err.status === 409 && err.code === 'openre.feed_in_door') return await inDoor(feed);
        if (err.status === 409 && err.code === 'openre.feed_no_destination') { feeds.delete(feed.streamId); pending.delete(feed.streamId); return 'none'; }
        if (feed.source && refusesSource(err)) {
            feeds.delete(feed.streamId);
            pending.delete(feed.streamId);
            console.log(`[OpenRe.Stream] stream ${feed.streamId} (${feed.source.kind}): OpenRe.Stream takes no feed from Live's address (${err.code || err.status}); Live restreams it`);
            // Refused on a retry (after a 5xx): nobody waits for this answer, so Live's restreams are started from here.
            // The stream is not offered again until it ends: that start, and any Start pressed, is Live's at once.
            if (feed.attempts > 0) {
                refused.add(feed.streamId);
                require('../streaming/restream-manager').autoStartForStream(feed.streamId, feed.userId, { protocol: feed.protocol, streamKey: feed.source.key })
                    .catch((e) => console.warn(`[Restream] stream ${feed.streamId}: Live's restreams did not start: ${e.message}`));
            }
            return null;
        }
        feed.lastError = err.message;
        console.warn(`[OpenRe.Stream] feed of stream ${feed.streamId} failed: ${err.message}`);
        if ((err.status || 0) === 0 || err.status >= 500 || err.code === 'openre.stream_busy') {
            if (feed.attempts < settings.retries) {
                feed.attempts++;
                feed.state = 'waiting';
                feed.timer = setTimeout(() => { if (current(feed)) { feed.state = 'starting'; announce(feed).catch(() => {}); } }, settings.retryMs);
                if (feed.timer.unref) feed.timer.unref();
                return 'waiting';
            }
        }
        feed.state = 'error';
        pending.delete(feed.streamId);
        return 'error';
    }
}

function fed(feed, what) {
    Object.assign(feed, { state: 'fed', lastError: null, attempts: 0 });
    console.log(`[OpenRe.Stream] stream ${feed.streamId} feeds session ${feed.sessionId} (${what}); Live runs no restream for it`);
    return settled(feed);
}

/** The feed is up (Live's own session there, or the door's): held sessions of the slot are settled, waiting Starts go out. */
function settled(feed) {
    for (const h of [...holds.values()]) {
        if (Number(h.userId) !== Number(feed.userId) || Number(h.slotId) !== Number(feed.slotId)) continue;
        if (h.sessionId === feed.sessionId) { forgetHeld(h); console.log(`[OpenRe.Stream] held session ${h.sessionId} goes on with stream ${feed.streamId}`); }
        else endHeldQuietly(h, 'source_changed');   // a new session there: the old one is over
    }
    runPending(feed.streamId);
    return 'fed';
}

/** The door's open session for this feed's slot, or null (none, or OpenRestream not read: the stream is announced). */
async function doorSessionOf(feed) {
    try { return await client.doorSession(feed.slotId, { subject: feed.subject }); } catch { return null; }
}

/** The door's session feeds the places: Live's feed is that session, and Live announces nothing of its own. */
function doorFed(feed, sessionId) {
    if (feed.timer) clearTimeout(feed.timer);
    Object.assign(feed, { door: true, sessionId, timer: null });
    console.log(`[OpenRe.Stream] stream ${feed.streamId} came in through the RTMP door: session ${sessionId} there feeds its places; Live announces no copy and runs no restream for it`);
    return settled(Object.assign(feed, { state: 'fed', lastError: null, attempts: 0 }));
}

/**
 * 409 openre.feed_in_door: final. The door has the stream (or its session starts at the door worker's next beat): Live
 * announces it no more and looks for that session, every doorLookMs up to doorLooks times. Not found by then, the feed
 * counts as fed with no session known: Starts go there as they are, and the Restream tab shows no place running.
 */
async function inDoor(feed) {
    if (!feed.door) console.log(`[OpenRe.Stream] stream ${feed.streamId}: OpenRe.Stream feeds its places from the RTMP door (openre.feed_in_door); Live announces no copy`);
    Object.assign(feed, { door: true, sessionId: null, lastError: null, attempts: 0 });
    const sid = await doorSessionOf(feed);
    if (!current(feed)) return 'busy';
    if (sid) return doorFed(feed, sid);
    if (feed.looks >= settings.doorLooks) {
        console.log(`[OpenRe.Stream] stream ${feed.streamId}: no door session seen there in ${feed.looks} looks; its Starts go there as they are`);
        return settled(Object.assign(feed, { state: 'fed' }));
    }
    feed.looks++;
    feed.state = 'waiting';
    feed.timer = setTimeout(() => { if (current(feed)) inDoor(feed).catch(() => {}); }, settings.doorLookMs);
    if (feed.timer.unref) feed.timer.unref();
    return 'waiting';
}

// Feeds whose announce waits for its answer: an End pressed meanwhile is meant for that answer's session too (endLost).
const unanswered = new Set();

/** An RTMP or JSMPEG stream: OpenRestream reads Live's loopback copy; nothing is made on the plane. Throws as announce. */
async function announceSource(feed) {
    unanswered.add(feed);
    try { return await announceNow(feed); } finally { unanswered.delete(feed); }
}

async function announceNow(feed) {
    const body = { live_slot_id: String(feed.slotId), live_stream_id: String(feed.streamId), source: { kind: feed.source.kind, url: feed.source.url } };
    let r = await client.announceFeed(body, { subject: feed.subject });
    if (r.status === 200 && r.feed && !keeps(feed, r.feed)) {
        await endThere(feed, r.feed.session_id, 'feed_restarted');
        r = await client.announceFeed(body, { subject: feed.subject });
    }
    // A feed let go meanwhile announces nothing again: its answer is settled below (settleLate), as before.
    if (current(feed) && r.feed && await endedByLive(r.feed.session_id) && current(feed)) r = await client.announceFeed(body, { subject: feed.subject });
    feed.sessionId = (r.feed && r.feed.session_id) || null;
    if (!current(feed)) { const sid = feed.sessionId; feed.sessionId = null; await settleLate(feed, sid); return 'busy'; }
    if (!feed.sessionId) throw new Error('OpenRe.Stream gave no session');
    feed.announcedUrl = feed.source.url;
    return fed(feed, `${feed.source.kind} from Live`);
}

async function stop(streamId, reason = 'stream_ended') {
    for (const run of looking.get(Number(streamId)) || []) run.cancelled = true;
    refused.delete(Number(streamId));
    pending.delete(Number(streamId));
    const h = holds.get(Number(streamId));
    const feed = feeds.get(Number(streamId));
    if (feed) feeds.delete(feed.streamId);
    let failed = null;
    if (h) {
        // A feed still waiting for its answer may be answered with this same session: that answer ends nothing again.
        if (feed) feed.endedThere = h.sessionId;
        try { await endHeld(h, reason); } catch (err) { failed = err; if (feed) feed.endedThere = null; }
    }
    if (!feed) { if (failed) throw failed; return !!h; }
    if (feed.timer) clearTimeout(feed.timer);
    closeConsumers(feed);
    const sid = feed.sessionId;
    feed.sessionId = null;
    if (!feed.door) await endThere(feed, sid, reason);   // the door's session is OpenRestream's: OBS leaving ends it
    if (failed) throw failed;   // the held one is still held: End now tries again
    return true;
}

const holds = new Map();   // Live stream id → { streamId, userId, slotId, subject, sessionId, protocol, at, timer, ending }
const holdOn = () => /^(1|true|on|yes)$/i.test(String(process.env.LIVE_OPENRE_HOLD || '').trim());
function forgetHeld(h) {
    if (holds.get(h.streamId) !== h) return false;
    holds.delete(h.streamId);
    clearTimeout(h.timer);
    return true;
}
/**
 * Ends a held session there; it is forgotten only once OpenRestream said so (or has it no more: 404, 409 already
 * ended), and only if it is still this hold. A failure is thrown and the hold stays, so End now can be pressed again.
 */
async function endHeld(h, reason = 'stream_ended') {
    if (holds.get(h.streamId) !== h) return false;
    // One end at a time: a second press (End now twice, End and End now) waits for the one on its way.
    if (h.ending) return await h.ending;
    h.ending = (async () => {
        console.log(`[OpenRe.Stream] held session ${h.sessionId} of stream ${h.streamId} ends (${reason})`);
        try { await client.endSession(h.sessionId, { subject: h.subject, reason }); } catch (err) {
            if (err.status !== 404 && err.status !== 409) {
                console.warn(`[OpenRe.Stream] held session ${h.sessionId} of stream ${h.streamId}: ending it failed: ${err.message}`);
                throw err;
            }
        }
        endedHeld.set(h.sessionId, Date.now());
        for (const [sid, at] of endedHeld) if (Date.now() - at > settings.heldMs) endedHeld.delete(sid);
        forgetHeld(h);
        return true;
    })();
    try { return await h.ending; } finally { h.ending = null; }
}
// Held sessions Live ended there (session id → when): a come-back answered with one of them is announced again.
const endedHeld = new Map();
/**
 * Whether OpenRestream's answer to a come-back names a held session Live is ending or has ended (End now or End while
 * OBS was away, still on its way there when the come-back was answered): that end is waited for first. Such a session
 * is over, so the come-back is announced again and gets a new one; an end that failed leaves it held, and it goes on.
 */
async function endedByLive(sessionId) {
    if (!sessionId) return false;
    const h = [...holds.values()].find((x) => x.sessionId === sessionId && x.ending);
    if (h) await h.ending.catch(() => {});
    return endedHeld.has(sessionId);
}
const endHeldQuietly = (h, reason) => endHeld(h, reason).catch(() => false);   // kept held: End now ends it later

/** A fed RTMP feed whose encoder was lost: its session stays there, on the card, held by Live until a come-back or an end. */
function hold(feed, sessionId) {
    const id = feed.streamId;
    const h = { streamId: id, userId: feed.userId, slotId: feed.slotId, subject: feed.subject, sessionId, protocol: feed.protocol, at: Date.now(), timer: null };
    const old = holds.get(id);
    if (old) forgetHeld(old);
    // OpenRestream ends it by itself after the person's minutes (60 at most); Live forgets it a minute after that.
    h.timer = setTimeout(() => forgetHeld(h), settings.heldMs);
    if (h.timer.unref) h.timer.unref();
    holds.set(id, h);
    return h;
}

/**
 * The answer to an announce that came after its feed was let go (current() false). A session Live is ending or has
 * ended there is over: it is neither held nor ended again. A newer feed of the same slot and kind owns that session now
 * (OpenRestream has one per slot): it is left alone. A feed lost meanwhile (release) keeps the session held, as a loss
 * after the answer would, under its own stream (a session held since the stream before it moves over); any other, also
 * one lost and then ended by the person (endLost), is ended.
 */
async function settleLate(feed, sessionId) {
    if (!sessionId || await endedByLive(sessionId)) return;
    const newer = () => [...feeds.values()].some((f) => Number(f.userId) === Number(feed.userId) && Number(f.slotId) === Number(feed.slotId) && f.protocol === feed.protocol);
    if (newer()) return;
    let h = heldOf(feed.userId, feed.slotId);
    if (h && h.sessionId !== sessionId) {
        await endHeldQuietly(h, 'source_changed');
        if (newer()) return;
        h = null;
    }
    // Nothing is waited for from here to the hold, so an End or a come-back never falls in between.
    if (feed.lost && holdOn()) {
        if (h) forgetHeld(h);
        hold(feed, sessionId);
        console.log(`[OpenRe.Stream] stream ${feed.streamId} was lost before its answer came: session ${sessionId} is held there`);
        return;
    }
    if (h) await endHeldQuietly(h);
    else if (feed.endedThere !== sessionId) await endThere(feed, sessionId, 'stream_ended');
}

/**
 * The source of a stream was lost, not ended: an RTMP feed is let go without an end (held there), any other stops. A
 * session held already stays held on a loss again, also while a come-back's announce still waits for its answer (that
 * feed is let go and its answer settled by settleLate, not ended).
 */
async function release(streamId) {
    const id = Number(streamId);
    const feed = feeds.get(id);
    const flv = !!feed && !!feed.source && feed.source.kind === 'flv';
    if (feed && feed.door) return await stop(id);   // never held, never ended: the door holds OBS, its session is its own
    if (!holdOn() || (feed && !flv) || (!feed && !holds.has(id))) return await stop(id);
    for (const run of looking.get(id) || []) run.cancelled = true;
    pending.delete(id);
    if (!feed) return true;
    feeds.delete(id);
    if (feed.timer) clearTimeout(feed.timer);
    if (feed.state !== 'fed' || !feed.sessionId) { feed.lost = true; return true; }
    const h = hold(feed, feed.sessionId);
    console.log(`[OpenRe.Stream] stream ${id} lost its source: session ${h.sessionId} is held there, not ended`);
    return true;
}

/** An End while a lost come-back still waits for its answer: that answer's session is then ended, not held (settleLate). */
function endLost(pick) { for (const f of unanswered) if (f.lost && pick(f)) f.lost = false; }

/**
 * End pressed on a stream (its row): with the hold on, its feed ends there at once, and so does whatever is held for its
 * slot while the encoder is away, also since the stream before it.
 */
async function ended(stream) {
    const id = Number(stream.id);
    const h = heldOf(stream.user_id, stream.managed_stream_id);
    if (!holdOn() && !h && !holds.has(id)) return false;
    endLost((f) => f.streamId === id);
    const did = await stop(id);
    return h && holds.get(h.streamId) === h ? await endHeld(h) : did;
}

/** This person's held session for a slot ({ streamId, sessionId, at, … }), or null. */
const heldOf = (userId, slotId) => [...holds.values()].find((h) => Number(h.userId) === Number(userId) && Number(h.slotId) === Number(slotId)) || null;
/** End now (the Restream tab) or Stop on one of its places: the held session of this person's slot ends at once. */
async function endHeldFor(userId, slotId, reason = 'stream_ended') {
    const h = heldOf(userId, slotId);
    endLost((f) => Number(f.userId) === Number(userId) && Number(f.slotId) === Number(slotId));
    return h ? await endHeld(h, reason) : false;
}

function move(streamId, { sessionId } = {}) {
    const feed = feeds.get(Number(streamId));
    if (!feed || feed.state !== 'fed' || feed.door) return false;   // a door stream: Live feeds nothing to move
    if (sessionId && sessionId === feed.sessionId) return true;
    closeConsumers(feed);   // the old session ended over there ('feed_handover')
    Object.assign(feed, { sessionId: null, state: 'starting', attempts: 0 });
    announce(feed).catch(() => {});
    return true;
}

/**
 * After Live (re)attaches to a media plane: the feed's tagged transports the plane still holds ({ roomId, transport,
 * info } each, info as createPlainConsumer's) are this process's feed again, on the same session there. A feed with a
 * kind missing is closed (the boot's resume announces it anew); one of a stream no longer live, or of a person whose
 * restreams no longer go through OpenRestream, is closed and its session there ended. A failed read closes it too: the
 * resume decides then, as after a restart without a plane.
 */
async function adopt(carried = []) {
    const byStream = new Map();
    for (const c of carried) {
        const tag = (c.transport.appData && c.transport.appData.openreFeed) || {};
        const id = Number(tag.streamId);
        byStream.set(id, [...(byStream.get(id) || []), { c, tag }]);
    }
    for (const [id, parts] of byStream) {
        const close = () => parts.forEach(({ c }) => sfu().closePlainConsumer(c.roomId, c.transport.id));
        const { sessionId, kinds = [] } = parts[0].tag;
        const whole = !!sessionId && kinds.includes('video') && parts.every(({ c, tag }) => c.info && tag.sessionId === sessionId)
            && kinds.every((k) => parts.some(({ tag }) => tag.kind === k));
        if (!whole || feeds.has(id)) { close(); continue; }
        let stream, subject;
        try {
            stream = await db.getStreamById(id);
            subject = stream && await require('../auth/identity-sync').subjectOf(stream.user_id);
        } catch { close(); continue; }
        const roomId = parts[0].c.roomId;
        const feed = { streamId: id, userId: stream && stream.user_id, slotId: stream && stream.managed_stream_id, roomId, subject, state: 'fed',
            sessionId, transports: parts.map(({ c }) => c.info), lastError: null, attempts: 0, since: Date.now(), timer: null };
        if (!stream || !stream.is_live || !subject) { close(); await endThere(feed, subject ? sessionId : null, 'stream_ended'); continue; }
        // The person's restreams went back to Live meanwhile (LIVE_RESTREAM_BY set back, or restream_by 'live'): the boot's
        // resume restreams the stream from Live, so this feed is closed and its session there ended, or both would
        // publish to the same keys.
        let by = 'live';
        try { by = await require('./restream-by').restreamBy(stream.user_id); } catch { /* unread: as Live */ }
        if (by !== 'openre') { close(); await endThere(feed, sessionId, 'feed_failed'); continue; }
        feeds.set(id, feed);
        console.log(`[OpenRe.Stream] stream ${id} feeds session ${sessionId} again after the restart (${kinds.join('+')}): the platforms stay connected`);
    }
}

// Door sessions a way back waits to see ended (leaveDoor): session id → wakes that wait (sessionEnded).
const doorEnds = new Map();

/**
 * The way back to Live's own restreaming (move.js look) of a stream that came in through the door: the door's session
 * there is ended, which ends its places only (OBS's push to Live goes on, and the door starts no other session for that
 * connection), and the feed stops once it has ended. → null: not a door stream (the caller stops it as before); true:
 * no door session feeds the places any more, Live may restream the stream; false: the end was refused or did not come
 * in doorLooks × doorLookMs, the places may still run from the door, so Live restreams nothing of this stream.
 */
async function leaveDoor(streamId, reason = 'feed_failed') {
    const feed = feeds.get(Number(streamId));
    if (!feed || !feed.door) return null;
    let sid = feed.sessionId;
    if (!sid) {
        try { sid = await client.doorSession(feed.slotId, { subject: feed.subject }); } catch (err) {
            console.warn(`[OpenRe.Stream] stream ${feed.streamId}: the door's session could not be read (${err.message}); Live restreams nothing of it`);
            return false;   // unread: it may feed the places
        }
    }
    if (sid) {
        let ended = false;
        try { await client.endSession(sid, { subject: feed.subject, reason }); } catch (err) {
            ended = err.status === 404 || err.status === 409;   // gone there already
            if (!ended) { console.warn(`[OpenRe.Stream] stream ${feed.streamId}: ending the door's session ${sid} failed (${err.message}); Live restreams nothing of it`); return false; }
        }
        if (!ended && !await doorEnded(sid)) {
            console.warn(`[OpenRe.Stream] stream ${feed.streamId}: the door's session ${sid} did not end in time; Live restreams nothing of it`);
            return false;
        }
    }
    console.log(`[OpenRe.Stream] stream ${feed.streamId}: the door's session ${sid || '(none seen)'} no longer feeds its places; OBS stays connected`);
    await stop(feed.streamId, reason);   // a door feed: nothing more is ended there
    return true;
}

/** true once the door's session has ended there: its event (sessionEnded) or a read, every doorLookMs, doorLooks times. */
async function doorEnded(sid) {
    let heard = false, wake = () => {};
    doorEnds.set(sid, () => { heard = true; wake(); });
    try {
        for (let look = 0; !heard && look < settings.doorLooks; look++) {
            let s = null;
            try { s = await client.getSession(sid); } catch (err) { if (err.status === 404) return true; }
            if (s && (s.state === 'ended' || s.state === 'failed')) return true;
            if (heard) break;
            await new Promise((r) => { const t = setTimeout(r, settings.doorLookMs); wake = () => { clearTimeout(t); r(); }; });
        }
        return heard;
    } finally { doorEnds.delete(sid); }
}

/**
 * openre.session.ended or failed (mirror.js): a door session is over there while OBS may stay connected (its places
 * ended only). The feed that had it forgets it, so the Restream tab, the channel page and the watch read no places of
 * it, and a way back waiting for that end goes on. → whether a feed had it.
 */
function sessionEnded(sessionId) {
    const wake = doorEnds.get(sessionId);
    if (wake) wake();
    let had = false;
    for (const f of feeds.values()) {
        if (!f.door || f.sessionId !== sessionId) continue;
        f.sessionId = null;
        had = true;
        console.log(`[OpenRe.Stream] stream ${f.streamId}: the door's session ${sessionId} ended there; Live reads its places no more`);
    }
    return had;
}

/** Whether a feed reads this door session, or a way back waits for its end (mirror.js: its end is for sessionEnded). */
const readsDoor = (sessionId) => doorEnds.has(sessionId) || [...feeds.values()].some((f) => f.door && f.sessionId === sessionId);

/** The OpenRestream session a stream feeds now, or null. */
const sessionOf = (streamId) => { const f = feeds.get(Number(streamId)); return f && f.state === 'fed' ? f.sessionId : null; };

/** For the admin page: who is fed, where, and the last error. */
const list = () => [...feeds.values()].map((f) => ({ stream_id: f.streamId, user_id: f.userId, state: f.state, session_id: f.sessionId,
    kinds: f.transports.map((t) => t.kind), source: f.source ? f.source.kind : null, door: !!f.door, last_error: f.lastError, since: new Date(f.since).toISOString() }));

/** 'fed', 'starting', 'waiting' or 'error' for a stream Live feeds or is handing over, else null. */
const stateOf = (streamId) => { const f = feeds.get(Number(streamId)); return f ? f.state : null; };

module.exports = { start, stop, release, ended, move, adopt, leaveDoor, sessionEnded, readsDoor, sessionOf, stateOf, list, whenFed, forget, holdOn, heldOf, endHeldFor, forgetHeld, settings, _feeds: feeds, _pending: pending, _holds: holds };
