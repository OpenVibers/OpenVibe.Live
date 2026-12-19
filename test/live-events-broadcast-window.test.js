'use strict';
/**
 * One go-live announce per durable broadcast (continuity, R1218-1812-1 round 2):
 * streams.broadcast_id groups a broadcast's parts -- a part created after an
 * UNEXPECTED end within the 30-minute grace joins that broadcast (repeat: toast
 * suppressed, chat live-line keyed by the broadcast, derived from the DB so a
 * restart loses nothing); a deliberate end never joins; a simultaneous second
 * slot is independent and announces fresh.
 *
 *   node --import ./test/helpers/pg-preload.mjs test/live-events-broadcast-window.test.js
 */
const assert = require('assert');
const path = require('path');

(async () => {
    const db = require('../server/db/database');
    await db.initDb();
    const delivery = require('../server/chat/chat-delivery');
    const sent = [];
    const origMessage = delivery.message, origAfter = delivery.after;
    delivery.message = (m) => { sent.push(m); return m; };
    delivery.after = (p, cb) => { if (typeof cb === 'function') cb(); };

    const liveEventsPath = require.resolve('../server/streaming/live-events');
    let liveEvents = require(liveEventsPath);
    const writes = [];
    const closeHandlers = [];
    const fakeReq = { headers: { 'user-agent': 'continuity-test' }, on: (ev, fn) => { if (ev === 'close') closeHandlers.push(fn); } };
    const fakeRes = { writeHead() {}, write(s) { writes.push(String(s)); }, end() {} };
    liveEvents.subscribe(fakeReq, fakeRes);
    const broadcasts = () => writes.join('').split('\n').filter((l) => l.startsWith('data:')).map((l) => JSON.parse(l.slice(5).trim()));
    const alex = { id: 7, username: 'alex', display_name: 'Alex', subject_id: 'usr_' + 'A'.repeat(26) };

    await db.run(`INSERT INTO users (id, username, display_name, stream_key) OVERRIDING SYSTEM VALUE VALUES (7, 'alex', 'Alex', ?)`, ['a'.repeat(32)]);
    const mkStream = async (userId) => (await db.get(`INSERT INTO streams (user_id, title, started_at, is_live) VALUES (?, 't', ov_now(), 1) RETURNING id`, [userId])).id;
    const rowOf = (id) => db.getStreamById(id);

    try {
        // 1. First go-live: fresh announce, chat line keyed by this broadcast.
        const A = await mkStream(7);
        await liveEvents.announceGoLive(await rowOf(A), alex);
        assert.strictEqual(broadcasts().at(-1).repeat, false, 'first announce is fresh');
        assert.strictEqual(sent.length, 1, 'first announce posts the chat live link');
        assert.strictEqual(sent[0].key, `live:link:7:${A}`, 'chat key names the durable broadcast');
        assert.strictEqual(Number((await rowOf(A)).broadcast_id), A, 'first stream is its own broadcast');

        // 2. Unexpected end, then a resumed part in a new stream within grace:
        // repeat (same broadcast), no second chat line, broadcast_id carried over
        // however long the first part ran -- grace is measured from its END.
        await db.endStream(A, 'heartbeat_lost');
        const B = await mkStream(7);
        await liveEvents.announceGoLive(await rowOf(B), alex);
        assert.strictEqual(broadcasts().at(-1).repeat, true, 'resumed part is a repeat of the same broadcast');
        assert.strictEqual(broadcasts().at(-1).broadcast_id, A, 'broadcast id follows the chain');
        assert.strictEqual(sent.length, 1, 'resume posts no second live line');
        assert.strictEqual(Number((await rowOf(B)).broadcast_id), A, 'resumed part persisted into the broadcast');

        // 3. A simultaneous independent slot (B still live) announces fresh.
        const C = await mkStream(7);
        await liveEvents.announceGoLive(await rowOf(C), alex);
        assert.strictEqual(broadcasts().at(-1).repeat, false, 'independent simultaneous slot is fresh');
        assert.strictEqual(Number((await rowOf(C)).broadcast_id), C, 'independent slot is its own broadcast');

        // 4. Restart derivation: fresh module, no memory -- B re-announced from
        // its persisted broadcast_id is still a repeat.
        delete require.cache[liveEventsPath];
        liveEvents = require(liveEventsPath);
        liveEvents.subscribe(fakeReq, fakeRes); // the fresh module has its own client set
        await liveEvents.announceGoLive(await rowOf(B), alex);
        assert.strictEqual(broadcasts().at(-1).repeat, true, 'after restart the resumed part is still derived from the DB');

        // 5. Deliberate ends never join: end everything deliberately, next
        // go-live is a new broadcast however soon.
        await db.endStream(B, 'streamer');
        await db.endStream(C, 'staff');
        const D = await mkStream(7);
        await liveEvents.announceGoLive(await rowOf(D), alex);
        assert.strictEqual(broadcasts().at(-1).repeat, false, 'after deliberate ends the next go-live is fresh');
        assert.strictEqual(Number((await rowOf(D)).broadcast_id), D);

        // 6. Grace expiry measured from the unexpected end: backdate A's end
        // beyond 30 minutes and a new part starts a new broadcast.
        await db.endStream(D, 'heartbeat_lost');
        const past = new Date(Date.now() - 31 * 60 * 1000).toISOString().replace('T', ' ').slice(0, 19);
        await db.run('UPDATE streams SET ended_at = ? WHERE id = ?', [past, A]);
        await db.run('UPDATE streams SET ended_at = ? WHERE id = ?', [past, D]);
        const E = await mkStream(7);
        await liveEvents.announceGoLive(await rowOf(E), alex);
        assert.strictEqual(broadcasts().at(-1).repeat, false, 'past the grace from the unexpected end, a new broadcast starts');
        assert.strictEqual(Number((await rowOf(E)).broadcast_id), E);

        // 7. Round 3: positive continuation identity. A different slot never
        // joins an ended slot's broadcast; the same slot still resumes even
        // though another slot started in between.
        await db.run(`INSERT INTO users (id, username, display_name, stream_key) OVERRIDING SYSTEM VALUE VALUES (8, 'sam', 'Sam', ?)`, ['b'.repeat(32)]);
        const sam = { id: 8, username: 'sam', display_name: 'Sam', subject_id: 'usr_' + 'B'.repeat(26) };
        const slot1 = (await db.get(`INSERT INTO managed_streams (user_id, slug, stream_key) VALUES (8, 'sam-1', ?) RETURNING id`, ['s1-' + 'x'.repeat(24)])).id;
        const slot2 = (await db.get(`INSERT INTO managed_streams (user_id, slug, stream_key) VALUES (8, 'sam-2', ?) RETURNING id`, ['s2-' + 'x'.repeat(24)])).id;
        const mkSlot = async (slot) => (await db.get(`INSERT INTO streams (user_id, managed_stream_id, title, started_at, is_live) VALUES (8, ?, 't', ov_now(), 1) RETURNING id`, [slot])).id;
        const A8 = await mkSlot(slot1);
        await liveEvents.announceGoLive(await rowOf(A8), sam);
        assert.strictEqual(broadcasts().at(-1).repeat, false, 'sam slot1 first go-live is fresh');
        await db.endStream(A8, 'heartbeat_lost');
        const B8 = await mkSlot(slot2);
        await liveEvents.announceGoLive(await rowOf(B8), sam);
        assert.strictEqual(broadcasts().at(-1).repeat, false, 'different slot does not join the ended slot broadcast');
        assert.strictEqual(Number((await rowOf(B8)).broadcast_id), B8, 'different slot is its own broadcast');
        const C8 = await mkSlot(slot1);
        await liveEvents.announceGoLive(await rowOf(C8), sam);
        assert.strictEqual(broadcasts().at(-1).repeat, true, 'same slot resumes despite the other slot starting between');
        assert.strictEqual(Number((await rowOf(C8)).broadcast_id), A8);

        // 8. RTMP reconnect: re-announcing the SAME row is a repeat (persisted claim).
        const sentBefore = sent.length;
        await liveEvents.announceGoLive(await rowOf(A8), sam);
        assert.strictEqual(broadcasts().at(-1).repeat, true, 're-announce of the same row is a repeat');
        assert.strictEqual(sent.length, sentBefore, 're-announce posts no second chat line');

        // A concurrent caller can hold a snapshot from before the winning claim. It should refresh
        // the player but never send another toast or chat line, even if the existence read fails.
        const stale = { ...(await rowOf(A8)), broadcast_announced_at: null };
        assert.strictEqual(await db.claimBroadcastAnnounce(A8), undefined, 'the announcement is already claimed');
        await liveEvents.announceGoLive(stale, sam);
        assert.strictEqual(broadcasts().at(-1).repeat, true, 'an existing claimed row still counts as a repeat');
        const getStreamById = db.getStreamById;
        let interruptedReads = 0;
        try {
            db.getStreamById = async (id) => {
                if (id !== A8) return getStreamById(id);
                interruptedReads++;
                throw new Error('fixture: temporary DB read failure');
            };
            await liveEvents.announceGoLive(stale, sam);
        } finally { db.getStreamById = getStreamById; }
        assert.strictEqual(interruptedReads, 1, 'the failed read followed the losing claim');
        assert.strictEqual(broadcasts().at(-1).repeat, true, 'an unavailable row check still refreshes the player as a repeat');
        assert.strictEqual(sent.length, sentBefore, 'the unavailable row check does not post a second chat line');

        // A missing row is different from an unavailable existence check: keep the old sparse-snapshot fallback.
        const missingId = 900001;
        assert.strictEqual(await rowOf(missingId), undefined);
        await liveEvents.announceGoLive({ id: missingId }, sam);
        assert.strictEqual(broadcasts().at(-1).repeat, false, 'a confirmed missing row still announces normally');
        assert.strictEqual(sent.length, sentBefore + 1);
        assert.strictEqual(sent.at(-1).key, `live:link:8:${missingId}`);

        // 9. End clicked after a transport drop: deliberate_end persists even
        // though end_reason stays heartbeat_lost; the next start is fresh.
        const D8 = await mkSlot(slot1);
        await liveEvents.announceGoLive(await rowOf(D8), sam);
        await db.endStream(D8, 'heartbeat_lost');
        await db.endStream(D8, 'streamer'); // the DELETE /:id path after the drop
        const dRow = await rowOf(D8);
        assert.strictEqual(Number(dRow.deliberate_end), 1, 'deliberate end persisted separately from the transport reason');
        assert.strictEqual(dRow.end_reason, 'heartbeat_lost', 'original end reason kept for history');
        const E8 = await mkSlot(slot1);
        await liveEvents.announceGoLive(await rowOf(E8), sam);
        assert.strictEqual(broadcasts().at(-1).repeat, false, 'start after deliberate End does not inherit the dropped broadcast');

        // 10. Same-second rows: a LATER id can never be the predecessor.
        await db.run(`INSERT INTO users (id, username, display_name, stream_key) OVERRIDING SYSTEM VALUE VALUES (9, 'kim', 'Kim', ?)`, ['c'.repeat(32)]);
        const kim = { id: 9, username: 'kim', display_name: 'Kim', subject_id: 'usr_' + 'C'.repeat(26) };
        const S9 = await mkStream(9);
        const L9 = await mkStream(9); // later id, same second
        await db.endStream(L9, 'heartbeat_lost');
        const sRow = await rowOf(S9);
        await db.run('UPDATE streams SET ended_at = ? WHERE id = ?', [sRow.created_at, L9]);
        await liveEvents.announceGoLive(await rowOf(S9), kim);
        assert.strictEqual(broadcasts().at(-1).repeat, false, 'later-id same-second row is not a predecessor');
        assert.strictEqual(Number((await rowOf(S9)).broadcast_id), S9);

        // 11. Round 4: slot identity is strict both ways. An unbound (null
        // slot) OBS stream never matches a managed slot, in either direction;
        // an unbound intervening stream does not break a same-slot resume.
        await db.run(`INSERT INTO users (id, username, display_name, stream_key) OVERRIDING SYSTEM VALUE VALUES (10, 'lee', 'Lee', ?)`, ['d'.repeat(32)]);
        const lee = { id: 10, username: 'lee', display_name: 'Lee', subject_id: 'usr_' + 'D'.repeat(26) };
        const leeSlot = (await db.get(`INSERT INTO managed_streams (user_id, slug, stream_key) VALUES (10, 'lee-1', ?) RETURNING id`, ['l1-' + 'x'.repeat(24)])).id;
        const mkLee = async (slot) => (await db.get(`INSERT INTO streams (user_id, managed_stream_id, title, started_at, is_live) VALUES (10, ?, 't', ov_now(), 1) RETURNING id`, [slot])).id;
        const A10 = await mkLee(null);
        await liveEvents.announceGoLive(await rowOf(A10), lee);
        assert.strictEqual(broadcasts().at(-1).repeat, false, 'lee unbound first go-live is fresh');
        await db.endStream(A10, 'heartbeat_lost');
        const B10 = await mkLee(leeSlot);
        await liveEvents.announceGoLive(await rowOf(B10), lee);
        assert.strictEqual(broadcasts().at(-1).repeat, false, 'slotted Studio start does not inherit an unbound recording');
        assert.strictEqual(Number((await rowOf(B10)).broadcast_id), B10);
        await db.endStream(B10, 'heartbeat_lost');
        const C10 = await mkLee(null);
        await liveEvents.announceGoLive(await rowOf(C10), lee);
        assert.strictEqual(broadcasts().at(-1).repeat, true, 'unbound start resumes only the unbound chain, not the slotted one');
        assert.strictEqual(Number((await rowOf(C10)).broadcast_id), A10, 'unbound start does not inherit a slotted broadcast');
        const D10 = await mkLee(leeSlot);
        await liveEvents.announceGoLive(await rowOf(D10), lee);
        assert.strictEqual(broadcasts().at(-1).repeat, true, 'same slot resumes; intervening unbound stream does not break the chain');
        assert.strictEqual(Number((await rowOf(D10)).broadcast_id), B10);

        // 12. Follow-up: a delayed End of the predecessor must not rewrite the
        // successor's already-issued broadcast ID on RTMP reconnect.
        await db.run(`INSERT INTO users (id, username, display_name, stream_key) OVERRIDING SYSTEM VALUE VALUES (11, 'max', 'Max', ?)`, ['e'.repeat(32)]);
        const max = { id: 11, username: 'max', display_name: 'Max', subject_id: 'usr_' + 'E'.repeat(26) };
        const P11 = await mkStream(11);
        await liveEvents.announceGoLive(await rowOf(P11), max);
        assert.strictEqual(broadcasts().at(-1).repeat, false, 'max first go-live is fresh');
        await db.endStream(P11, 'heartbeat_lost');
        const S11 = await mkStream(11);
        const sent11 = sent.length;
        await liveEvents.announceGoLive(await rowOf(S11), max);
        assert.strictEqual(broadcasts().at(-1).repeat, true, 'resumed part joins the broadcast');
        assert.strictEqual(Number((await rowOf(S11)).broadcast_id), P11, 'successor issued the predecessor broadcast id');
        assert.strictEqual(sent.length, sent11, 'resume posts no chat line');
        // The delayed End click lands on the predecessor now (after the drop):
        await db.endStream(P11, 'streamer');
        assert.strictEqual(Number((await rowOf(P11)).deliberate_end), 1, 'delayed End persisted on the predecessor');
        // RTMP reconnect re-announces the successor row:
        await liveEvents.announceGoLive(await rowOf(S11), max);
        assert.strictEqual(broadcasts().at(-1).repeat, true, 'reconnect keeps the issued broadcast (still a repeat)');
        assert.strictEqual(broadcasts().at(-1).broadcast_id, P11, 'issued broadcast id preserved');
        assert.strictEqual(Number((await rowOf(S11)).broadcast_id), P11, 'stored broadcast id not rewritten');
        assert.strictEqual(sent.length, sent11, 'reconnect posts no second chat line');

        // 13. A failed identity resolution never announces as a NEW broadcast: no
        // event, no chat line, no claim — the retry announces once, as the resume.
        await db.run(`INSERT INTO users (id, username, display_name, stream_key) OVERRIDING SYSTEM VALUE VALUES (12, 'ned', 'Ned', ?)`, ['f'.repeat(32)]);
        const ned = { id: 12, username: 'ned', display_name: 'Ned', subject_id: 'usr_' + 'F'.repeat(26) };
        const P12 = await mkStream(12);
        await liveEvents.announceGoLive(await rowOf(P12), ned);
        assert.strictEqual(broadcasts().at(-1).repeat, false, 'ned first go-live is fresh');
        await db.endStream(P12, 'heartbeat_lost');
        const S12 = await mkStream(12);
        const sent12 = sent.length;
        const bcBefore = broadcasts().length;
        const resolveOrig = db.resolveStreamBroadcastId;
        try {
            db.resolveStreamBroadcastId = async () => { throw new Error('fixture: temporary resolver read failure'); };
            await liveEvents.announceGoLive(await rowOf(S12), ned);
        } finally { db.resolveStreamBroadcastId = resolveOrig; }
        assert.strictEqual(broadcasts().length, bcBefore + 1, 'failed resolution still emits the recovery event');
        assert.strictEqual(broadcasts().at(-1).repeat, true, 'recovery event is marked repeat (no toast as a fresh broadcast)');
        assert.strictEqual(broadcasts().at(-1).stream_id, S12, 'recovery event names this stream so players can swap');
        assert.strictEqual(sent.length, sent12, 'failed resolution posts no chat line');
        assert.strictEqual((await rowOf(S12)).broadcast_announced_at, null, 'recovery does not consume the announcement claim');
        await liveEvents.announceGoLive(await rowOf(S12), ned);
        assert.strictEqual(broadcasts().at(-1).repeat, true, 'retry announces as the resumed broadcast');
        assert.strictEqual(broadcasts().at(-1).broadcast_id, P12, 'retry carries the predecessor broadcast id');
        assert.strictEqual(sent.length, sent12, 'retry posts no second chat line');

        console.log('live-events-broadcast-window: durable broadcast dedupe, simultaneous slots, deliberate ends, expiry all pass');
    } finally {
        delivery.message = origMessage; delivery.after = origAfter;
        for (const fn of closeHandlers) fn();
        liveEvents.closeAll();
        await db.close();
        await globalThis.__ovChatTestDbClose?.();
    }
})().catch((e) => { console.error(e); process.exit(1); });
