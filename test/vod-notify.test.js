'use strict';
// A finished public recording of a Live stream is said in chat (server/media-proxy/vod-notify.js; plan 2026-11-13 §H
// item 14). What this proves:
//   - a public recording of a Live stream goes to its channel's chat and to global chat, as Live's /vod/<id> with its
//     title and length, keyed so a second vod.ready posts nothing new;
//   - not a word for a private recording, one that is not a stream's, or one under two minutes;
//   - not a word for an unlisted slot's recording (asked again right before the line, a failed read counts as
//     unlisted), nor for one shared with named people only, whatever its old visibility says; Chat's retries of a
//     line ask both again before each attempt (the real chat-client, only fetch stubbed);
//   - an 18+ stream's recording goes to its channel only;
//   - global chat hears a channel at most once in 30 minutes, and six recordings an hour in all;
//   - a failed channel line does not stop the global one;
//   - a recording waits for its closed receipt, every part's own VOD detail to be final-ready, and the card link to be
//     public, deferring on lookup errors instead of locking in a short or private card.
//   node test/vod-notify.test.js
const assert = require('assert');
const { createVodNotify, length, GLOBAL_GAP_MS } = require('../server/media-proxy/vod-notify');

const streams = {
    10: { id: 10, user_id: 1, title: 'Robot rally', is_nsfw: 0 },
    11: { id: 11, user_id: 2, title: 'After dark', is_nsfw: 1 },
};
for (let i = 20; i < 30; i++) streams[i] = { id: i, user_id: 100 + i, title: `Stream ${i}`, is_nsfw: 0 };
const users = { 1: { id: 1, username: 'maticus', display_name: 'Maticus' }, 2: { id: 2, username: 'night' } };
// The unlisted slots' streams; a stream in `unlistedFails` has a read that throws.
const unlistedIds = new Set();
const unlistedFails = new Set();
const db = {
    getStreamById: async (id) => streams[id] || null,
    getUserById: async (id) => users[id] || null,
    isStreamUnlisted: async (id) => { if (unlistedFails.has(Number(id))) throw new Error('db down'); return unlistedIds.has(Number(id)); },
};
const readyVod = (id, extra = {}) => ({
    id: Number(id), status: 'ready', visibility: 'public', is_public: true, is_recording: false, duration_seconds: 600, ...extra,
});

/** A joined recording whose part VOD details are looked up per id (the joined-recording DTO has no readiness fields). */
function recLookup(recId, firstVodId, key) {
    const vods = new Map();
    function set(partsCount, durationMs, state, seq) {
        const each = Math.round(durationMs / partsCount);
        const parts = Array.from({ length: partsCount }, (_, i) => ({
            seq: i + 1, vod_id: firstVodId + i, start_ms: each * i, duration_ms: each,
        }));
        for (const p of parts) vods.set(p.vod_id, readyVod(p.vod_id, { duration_seconds: p.duration_ms / 1000 }));
        const recording = {
            id: recId, key, state, vod_id: firstVodId, duration_ms: durationMs, parts,
            this_part: { seq, vod_id: firstVodId + seq - 1 },
        };
        const detail = { ...vods.get(firstVodId + seq - 1), recording };
        vods.set(firstVodId + seq - 1, detail);
        return detail;
    }
    return { set, vods, recordingOf: async (id) => vods.get(Number(id)) || null };
}

(async () => {
    let t = 1_800_000_000_000;
    const sent = [];
    const keys = new Set();
    // Chat keeps a line's key: the same key twice is one line.
    const deliver = async (b) => { if (keys.has(b.key)) return null; keys.add(b.key); sent.push(b); return sent.length; };
    const lookup = (id) => readyVod(id);
    const n = createVodNotify({ db, deliver, recordingOf: async (id) => lookup(id), partCountOf: async () => 1, base: 'https://openvibe.live/', now: () => t, log: { warn() {} } });

    let r = await n.announce({ id: 501, stream_id: 10, visibility: 'public', title: 'Robot rally: the final', duration_seconds: 3725 });
    assert.deepStrictEqual(r.posted, ['channel', 'global']);
    const [channel, global] = sent;
    assert.strictEqual(channel.message, '\u{1F4FC} Maticus saved a broadcast: “Robot rally: the final” (1h 02m) at https://openvibe.live/vod/501');
    assert.deepStrictEqual([channel.stream_id, channel.channel_user_id, channel.key, channel.message_type, channel.user_id], [10, 1, 'vod:link:501', 'system', null]);
    // 12-16: the streamer's name for the card (the poster is OpenVibe.Live).
    assert.deepStrictEqual(channel.metadata, { kind: 'vod_link', url: 'https://openvibe.live/vod/501', vod_id: 501, title: 'Robot rally: the final', name: 'Maticus', duration: 3725 });
    assert.deepStrictEqual([global.is_global, global.key, global.stream_id], [true, 'vod:link:501:global', undefined]);

    // A repair sends vod.ready again: Chat's keys keep it to the lines already said.
    await n.announce({ id: 501, stream_id: 10, is_public: true, title: 'Robot rally: the final', duration_seconds: 3725 });
    assert.strictEqual(sent.length, 2, 'a second vod.ready posts nothing new');

    for (const [data, why] of [
        [{ id: 502, stream_id: 10, visibility: 'private', duration_seconds: 900 }, 'not public'],
        [{ id: 503, visibility: 'public', duration_seconds: 900 }, 'not a Live stream\'s recording'],
        [{ id: 504, stream_id: 10, visibility: 'public', duration_seconds: 90 }, 'too short'],
        [{ id: 505, stream_id: 999, visibility: 'public', duration_seconds: 900 }, 'no stream'],
    ]) {
        r = await n.announce(data);
        assert.deepStrictEqual([r.posted, r.why], [[], why]);
    }
    assert.strictEqual(sent.length, 2);

    // 18+: the channel only.
    r = await n.announce({ id: 506, stream_id: 11, visibility: 'public', duration_seconds: 600 });
    assert.deepStrictEqual(r.posted, ['channel']);
    assert.ok(sent[sent.length - 1].message.startsWith('\u{1F4FC} night saved a broadcast: “After dark” (10 min)'), 'the stream\'s title when the recording has none');

    // The same channel again within 30 minutes: its own chat, not global.
    t += 10 * 60 * 1000;
    r = await n.announce({ id: 507, stream_id: 10, visibility: 'public', duration_seconds: 600 });
    assert.deepStrictEqual(r.posted, ['channel']);
    t += GLOBAL_GAP_MS;
    r = await n.announce({ id: 508, stream_id: 10, visibility: 'public', duration_seconds: 600 });
    assert.deepStrictEqual(r.posted, ['channel', 'global'], 'after the gap, global again');

    // Six recordings an hour in global chat, whoever made them.
    const globals = () => sent.filter((b) => b.is_global).length;
    const before = globals();
    for (let i = 20; i < 28; i++) await n.announce({ id: 600 + i, stream_id: i, visibility: 'public', duration_seconds: 300 });
    assert.strictEqual(globals() - before, 4, 'the hour already had two (501 and 508): four more, then the cap of six');

    // A failed channel line does not stop the global one.
    t += 2 * 3600_000;
    const flaky = createVodNotify({ db, recordingOf: async (id) => lookup(id), partCountOf: async () => 1,
        deliver: async (b) => { if (!b.is_global) throw new Error('Chat away'); return 1; }, now: () => t, log: { warn() {} } });
    r = await flaky.announce({ id: 700, stream_id: 10, visibility: 'public', duration_seconds: 600 });
    assert.deepStrictEqual(r.posted, ['global']);

    // 12-15 (the owner: "why is it displaying notifications about old broadcasts?"): a recording ready long after its
    // stream ended (a repair of one hidden since its first ready failed) is not said; one ready soon after is. A part
    // ready while the stream is still live waits for its logical recording's durable close (no standalone reconnect card).
    const at = (ms) => new Date(ms).toISOString().replace('T', ' ').slice(0, 19);
    streams[40] = { id: 40, user_id: 1, title: 'Days ago', is_live: 0, ended_at: at(t - 5 * 3600 * 1000) };
    streams[41] = { id: 41, user_id: 1, title: 'An hour ago', is_live: 0, ended_at: at(t - 3600 * 1000) };
    streams[42] = { id: 42, user_id: 1, title: 'Still live', is_live: 1, ended_at: null };
    const late = createVodNotify({ db, deliver, recordingOf: async (id) => lookup(id), partCountOf: async () => 1, now: () => t, log: { warn() {} } });
    r = await late.announce({ id: 940, stream_id: 40, visibility: 'public', duration_seconds: 4000 });
    assert.deepStrictEqual(r.posted, [], 'a recording ready 5 h after its stream ended is not said');
    assert.ok(/^late: the stream ended 5 h before it was ready$/.test(r.why), r.why);
    r = await late.announce({ id: 941, stream_id: 41, visibility: 'public', duration_seconds: 4000 });
    assert.ok(r.posted.includes('channel'), 'ready an hour after the stream: said');
    r = await late.announce({ id: 942, stream_id: 42, visibility: 'public', duration_seconds: 4000 });
    assert.deepStrictEqual([r.posted, r.why], [[], 'stream still live'], 'a part ready while the stream is live waits for its close');

    // Continuity plan: one saved-broadcast card per broadcast recording, not one per part; the card waits for the
    // last part and carries the whole recording's length, first part's URL and the resumed count.
    {
        streams[50] = { id: 50, user_id: 1, title: 'Robot stream', is_live: 1 };
        const recId = 'med_01JQ8Z6K6M0V8Y2Q3R4S5T6V7W';
        const recSent = [];
        const recKeys = new Set();
        const recDeliver = async (b) => { if (recKeys.has(b.key)) return null; recKeys.add(b.key); recSent.push(b); return recSent.length; };
        const rec = recLookup(recId, 801, 'stream:50');
        rec.set(3, 5_400_000, 'open', 1);
        const recNotify = createVodNotify({ db, deliver: recDeliver, recordingOf: rec.recordingOf, now: () => t, log: { warn() {} } });
        r = await recNotify.announce({ id: 801, stream_id: 50, visibility: 'public', title: 'Robot stream', duration_seconds: 1800 });
        assert.deepStrictEqual([r.posted, r.why], [[], 'recording part not last yet'], 'an earlier part does not post its own card');
        assert.strictEqual(recSent.length, 0);
        rec.set(3, 5_400_000, 'open', 2);
        r = await recNotify.announce({ id: 802, stream_id: 50, visibility: 'public', title: 'Robot stream', duration_seconds: 1800 });
        assert.deepStrictEqual([r.posted, r.why], [[], 'recording part not last yet']);
        // The closed recording posts the one card; an open snapshot is only a stale part list (even after the stream ended).
        streams[50].is_live = 0;
        rec.set(3, 5_400_000, 'open', 3);
        r = await recNotify.announce({ id: 803, stream_id: 50, visibility: 'public', title: 'Robot stream', duration_seconds: 1800 });
        assert.deepStrictEqual([r.posted, r.why], [[], 'recording not finalized yet'], 'an open snapshot after the stream ended waits for the closed recording');
        assert.strictEqual(recSent.length, 0);
        rec.set(3, 5_400_000, 'closed', 3);
        r = await recNotify.announce({ id: 803, stream_id: 50, visibility: 'public', title: 'Robot stream', duration_seconds: 1800 });
        assert.deepStrictEqual(r.posted, ['channel', 'global'], 'the closed recording posts the one broadcast card');
        assert.strictEqual(recSent.length, 2, 'one channel line and one global line, not one per part');
        const ch = recSent[0];
        assert.strictEqual(ch.key, `vod:link:rec:${recId}`);
        assert.strictEqual(ch.message, '\u{1F4FC} Maticus saved a broadcast: “Robot stream” (1h 30m) at https://openvibe.live/vod/801');
        assert.deepStrictEqual([ch.metadata.url, ch.metadata.vod_id, ch.metadata.duration, ch.metadata.recording_id, ch.metadata.parts, ch.metadata.resumed],
            ['https://openvibe.live/vod/801', 801, 5400, recId, 3, 2]);
        assert.strictEqual(recSent[1].key, `vod:link:rec:${recId}:global`);
        r = await recNotify.announce({ id: 803, stream_id: 50, visibility: 'public', title: 'Robot stream', duration_seconds: 1800 });
        assert.deepStrictEqual(r.posted, [], 'the same recording keys dedupe a repeat (Chat keeps the key)');
        assert.strictEqual(recSent.length, 2);

        // One known recording part growing to two must not post the short first part: Chat would dedupe the full card.
        streams[51] = { id: 51, user_id: 1, title: 'Growing stream', is_live: 1 };
        const growId = 'med_01JQ8Z6K6M0V8Y2Q3R4S5T6V7Y';
        const growSent = [];
        const growKeys = new Set();
        const growDeliver = async (b) => { if (growKeys.has(b.key)) return null; growKeys.add(b.key); growSent.push(b); return growSent.length; };
        const grow = recLookup(growId, 951, 'stream:51');
        grow.set(1, 60_000, 'open', 1);
        const growNotify = createVodNotify({ db, deliver: growDeliver, recordingOf: grow.recordingOf, now: () => t, log: { warn() {} } });
        r = await growNotify.announce({ id: 951, stream_id: 51, visibility: 'public', title: 'Growing stream', duration_seconds: 60 });
        assert.deepStrictEqual([r.posted, r.why], [[], 'recording not finalized yet'], 'a one-part open recording waits, not posts short');
        assert.strictEqual(growSent.length, 0);
        grow.set(2, 120_000, 'open', 2);
        streams[51].is_live = 0;
        r = await growNotify.announce({ id: 952, stream_id: 51, visibility: 'public', title: 'Growing stream', duration_seconds: 60 });
        assert.deepStrictEqual([r.posted, r.why], [[], 'recording not finalized yet'], 'an open two-part snapshot after stream end still waits');
        assert.strictEqual(growSent.length, 0);
        grow.set(2, 120_000, 'closed', 2);
        r = await growNotify.announce({ id: 952, stream_id: 51, visibility: 'public', title: 'Growing stream', duration_seconds: 60 });
        assert.deepStrictEqual(r.posted, ['channel', 'global'], 'the closed grown recording posts one full card');
        assert.strictEqual(growSent.length, 2);
        assert.strictEqual(growSent[0].key, `vod:link:rec:${growId}`);
        assert.deepStrictEqual([growSent[0].metadata.duration, growSent[0].metadata.parts, growSent[0].metadata.resumed], [120, 2, 1]);
        assert.match(growSent[0].message, /\(2 min\)/);

        // An authoritative closed recording posts its one-part card even without a stream-end read.
        const direct = createVodNotify({ db, deliver: recDeliver, now: () => t, log: { warn() {} } });
        r = await direct.announce({ id: 901, stream_id: 50, visibility: 'public', title: 'Solo', duration_seconds: 300,
            recording: { id: 'med_01JQ8Z6K6M0V8Y2Q3R4S5T6V7X', state: 'closed', vod_id: 901, duration_ms: 300_000, parts: [{ seq: 1, vod_id: 901, start_ms: 0, duration_ms: 300_000 }] } });
        assert.strictEqual(r.posted[0], 'channel');
        assert.strictEqual(recSent[recSent.length - (r.posted.includes('global') ? 2 : 1)].key, 'vod:link:rec:med_01JQ8Z6K6M0V8Y2Q3R4S5T6V7X');

        // A first VOD-ready during reconnect grace has no joined recording yet; it must not post standalone and then
        // let the closed two-part recording post a second card.
        streams[52] = { id: 52, user_id: 1, title: 'Reconnect', is_live: 1 };
        const lateRecId = 'med_01JQ8Z6K6M0V8Y2Q3R4S5T6V7Z';
        const reconnectSent = [];
        const reconnectKeys = new Set();
        const reconnect = recLookup(lateRecId, 960, 'stream:52');
        const reconnectNotify = createVodNotify({ db, recordingOf: reconnect.recordingOf,
            deliver: async (b) => { if (reconnectKeys.has(b.key)) return null; reconnectKeys.add(b.key); reconnectSent.push(b); return reconnectSent.length; },
            now: () => t, log: { warn() {} } });
        r = await reconnectNotify.announce({ id: 960, stream_id: 52, visibility: 'public', title: 'Reconnect', duration_seconds: 180 });
        assert.deepStrictEqual([r.posted, r.why], [[], 'stream still live'], 'first VOD-ready during reconnect grace posts no standalone card');
        assert.strictEqual(reconnectSent.length, 0);
        streams[52].is_live = 0;
        reconnect.set(2, 540_000, 'closed', 2);
        r = await reconnectNotify.announce({ id: 961, stream_id: 52, visibility: 'public', title: 'Reconnect', duration_seconds: 180 });
        assert.deepStrictEqual(r.posted, ['channel', 'global'], 'the closed two-part recording posts the one card');
        assert.strictEqual(reconnectSent.length, 2);
        assert.strictEqual(reconnectSent[0].key, `vod:link:rec:${lateRecId}`);
        assert.deepStrictEqual([reconnectSent[0].metadata.parts, reconnectSent[0].metadata.resumed, reconnectSent[0].metadata.duration], [2, 1, 540]);
        r = await reconnectNotify.announce({ id: 961, stream_id: 52, visibility: 'public', title: 'Reconnect', duration_seconds: 180 });
        assert.deepStrictEqual(r.posted, [], 'repeating the close notice is deduped by the recording key');
        assert.strictEqual(reconnectSent.length, 2);
    }

    // A late part after stream end must not publish from an open two-part snapshot and then ignore the closed three-part
    // recording under the same key.
    {
        streams[53] = { id: 53, user_id: 1, title: 'Late part', is_live: 0 };
        const lateId = 'med_01JQ8Z6K6M0V8Y2Q3R4S5T6V7W';
        const lateSent = [];
        const lateKeys = new Set();
        const lateRec = recLookup(lateId, 970, 'stream:53');
        lateRec.set(2, 120_000, 'open', 2);
        const lateNotify = createVodNotify({ db, recordingOf: lateRec.recordingOf,
            deliver: async (b) => { if (lateKeys.has(b.key)) return null; lateKeys.add(b.key); lateSent.push(b); return lateSent.length; },
            now: () => t, log: { warn() {} } });
        r = await lateNotify.announce({ id: 971, stream_id: 53, visibility: 'public', title: 'Late part', duration_seconds: 60 });
        assert.deepStrictEqual([r.posted, r.why], [[], 'recording not finalized yet'], 'an open stale snapshot after Live ends posts nothing');
        assert.strictEqual(lateSent.length, 0);
        lateRec.set(3, 180_000, 'closed', 3);
        r = await lateNotify.announce({ id: 972, stream_id: 53, visibility: 'public', title: 'Late part', duration_seconds: 60 });
        assert.deepStrictEqual(r.posted, ['channel', 'global'], 'the closed three-part recording publishes the full card');
        assert.strictEqual(lateSent.length, 2);
        assert.deepStrictEqual([lateSent[0].key, lateSent[0].metadata.parts, lateSent[0].metadata.resumed, lateSent[0].metadata.duration],
            [`vod:link:rec:${lateId}`, 3, 2, 180]);
    }

    // A closed recording whose final part is still growing (even with a positive duration in the joined DTO) must wait
    // for each part's own VOD detail to be final-ready; the card length comes from the final part details, not a stale
    // short recording duration.
    {
        streams[54] = { id: 54, user_id: 1, title: 'Still processing', is_live: 0 };
        const procRecId = 'med_01JQ8Z6K6M0V8Y2Q3R4S5T6V7V';
        const procSent = [];
        const procKeys = new Set();
        const procVods = new Map([
            [980, readyVod(980, { duration_seconds: 1800 })],
            [981, readyVod(981, { status: 'recording', is_recording: true, duration_seconds: 1800 })],
        ]);
        const procNotify = createVodNotify({ db, recordingOf: async (id) => procVods.get(Number(id)) || null,
            deliver: async (b) => { if (procKeys.has(b.key)) return null; procKeys.add(b.key); procSent.push(b); return procSent.length; },
            now: () => t, log: { warn() {} } });
        const recOf = (durationMs) => ({ id: procRecId, key: 'stream:54', state: 'closed', vod_id: 980, duration_ms: durationMs,
            parts: [{ seq: 1, vod_id: 980, duration_ms: durationMs / 2 }, { seq: 2, vod_id: 981, duration_ms: durationMs / 2 }] });
        r = await procNotify.announce({ id: 981, stream_id: 54, visibility: 'public', title: 'Still processing', duration_seconds: 1800,
            recording: recOf(1_800_000) });
        assert.deepStrictEqual([r.posted, r.why], [[], 'recording part still processing'], 'a growing part with a positive joined duration still waits');
        assert.strictEqual(procSent.length, 0);
        procVods.set(981, readyVod(981, { duration_seconds: 1800 }));
        r = await procNotify.announce({ id: 981, stream_id: 54, visibility: 'public', title: 'Still processing', duration_seconds: 1800,
            recording: recOf(3_600_000) });
        assert.deepStrictEqual(r.posted, ['channel', 'global'], 'the ready full recording posts the one full card');
        assert.strictEqual(procSent.length, 2);
        assert.deepStrictEqual([procSent[0].key, procSent[0].metadata.parts, procSent[0].metadata.resumed, procSent[0].metadata.duration],
            [`vod:link:rec:${procRecId}`, 2, 1, 3600], 'the joined playable length is used');
        assert.match(procSent[0].message, /\(1h 00m\)/);
        r = await procNotify.announce({ id: 981, stream_id: 54, visibility: 'public', title: 'Still processing', duration_seconds: 1800,
            recording: recOf(3_600_000) });
        assert.deepStrictEqual(r.posted, [], 'the ready update does not duplicate the posted card');

        // Joined playable duration wins over a longer physical file duration on the part/link VOD detail (87.5 s replay
        // and a 270 s replay whose physical file says 600 s): never posted as 600 s or over the two-minute minimum.
        const playRecId = 'med_01JQ8Z6K6M0V8Y2Q3R4S5T6V7R';
        const playSent = [];
        const playVods = new Map([
            [995, readyVod(995, { duration_seconds: 600 })],
            [996, readyVod(996, { duration_seconds: 600 })],
        ]);
        const playNotify = createVodNotify({ db, recordingOf: async (id) => playVods.get(Number(id)) || null,
            deliver: async (b) => { playSent.push(b); return playSent.length; }, now: () => t, log: { warn() {} } });
        const playRec = (durationMs) => ({ id: playRecId, key: 'stream:57', state: 'closed', vod_id: 995, duration_ms: durationMs,
            parts: [{ seq: 1, vod_id: 995, duration_ms: durationMs }, { seq: 2, vod_id: 996, duration_ms: 0 }] });
        streams[57] = { id: 57, user_id: 1, title: 'Replay', is_live: 0 };
        r = await playNotify.announce({ id: 996, stream_id: 57, visibility: 'public', title: 'Replay', duration_seconds: 600,
            recording: playRec(87_500) });
        assert.deepStrictEqual([r.posted, r.why], [[], 'too short'], '87.5 s joined replay is not 600 s and stays under two minutes');
        assert.strictEqual(playSent.length, 0);
        r = await playNotify.announce({ id: 996, stream_id: 57, visibility: 'public', title: 'Replay', duration_seconds: 600,
            recording: playRec(270_000) });
        assert.strictEqual(r.posted[0], 'channel');
        assert.strictEqual(playSent[0].metadata.duration, 270, 'the 270 s joined replay keeps its playable length');
        assert.match(playSent[0].message, /\(4 min\)/);
    }

    // Lookup errors defer rather than publish on stale data, and the actual card link must be public.
    {
        streams[55] = { id: 55, user_id: 1, title: 'Lookup', is_live: 0 };
        let mode = 'error';
        const lookupSent = [];
        const lookupKeys = new Set();
        const lookupRecordingOf = async (id) => {
            if (mode === 'error') throw new Error('Media down');
            if (mode === 'private') return readyVod(id, { visibility: 'private', is_public: false });
            if (mode === 'part-error') return Number(id) === 990 ? readyVod(id) : (() => { throw new Error('part down'); })();
            return readyVod(id);
        };
        const lookupNotify = createVodNotify({ db, partCountOf: async () => 1, recordingOf: lookupRecordingOf,
            deliver: async (b) => { if (lookupKeys.has(b.key)) return null; lookupKeys.add(b.key); lookupSent.push(b); return lookupSent.length; },
            now: () => t, log: { warn() {} } });
        r = await lookupNotify.announce({ id: 990, stream_id: 55, visibility: 'public', title: 'Lookup', duration_seconds: 600 });
        assert.deepStrictEqual([r.posted, r.why], [[], 'recording lookup failed'], 'a recording lookup error defers');
        mode = 'private';
        r = await lookupNotify.announce({ id: 990, stream_id: 55, visibility: 'public', title: 'Lookup', duration_seconds: 600 });
        assert.deepStrictEqual([r.posted, r.why], [[], 'card link not public'], 'the actual card link must still be public');
        assert.strictEqual(lookupSent.length, 0);

        streams[56] = { id: 56, user_id: 1, title: 'Part error', is_live: 0 };
        const partRecId = 'med_01JQ8Z6K6M0V8Y2Q3R4S5T6V7T';
        const partNotify = createVodNotify({ db, recordingOf: lookupRecordingOf, deliver: async (b) => { lookupSent.push(b); return 1; }, now: () => t, log: { warn() {} } });
        mode = 'part-error';
        r = await partNotify.announce({ id: 990, stream_id: 56, visibility: 'public', title: 'Part error', duration_seconds: 600,
            recording: { id: partRecId, key: 'stream:56', state: 'closed', vod_id: 990, duration_ms: 1_200_000,
                parts: [{ seq: 1, vod_id: 990, duration_ms: 600_000 }, { seq: 2, vod_id: 991, duration_ms: 600_000 }] } });
        assert.deepStrictEqual([r.posted, r.why], [[], 'recording part lookup failed'], 'a part lookup error defers');
        assert.strictEqual(lookupSent.length, 0);
    }

    // ── An unlisted slot's recording, or one shared with named people only, is said nowhere ──
    {
        for (let i = 60; i < 66; i++) streams[i] = { id: i, user_id: 200 + i, title: `Quiet ${i}`, is_nsfw: 0, is_live: 0 };
        const quietSent = [];
        const quietVods = new Map();
        const quiet = createVodNotify({ db, deliver: async (b) => { quietSent.push(b); return quietSent.length; },
            recordingOf: async (id) => quietVods.get(Number(id)) || readyVod(id), partCountOf: async () => 1, now: () => t, log: { warn() {} } });

        unlistedIds.add(60);
        r = await quiet.announce({ id: 1060, stream_id: 60, visibility: 'public', title: 'Unlisted slot', duration_seconds: 900 });
        assert.deepStrictEqual([r.posted, r.why], [[], 'unlisted'], 'an unlisted slot\'s public recording: no line');

        unlistedFails.add(61);
        r = await quiet.announce({ id: 1061, stream_id: 61, visibility: 'public', title: 'Read fails', duration_seconds: 900 });
        assert.deepStrictEqual([r.posted, r.why], [[], 'unlisted'], 'a failed unlisted read counts as unlisted');

        r = await quiet.announce({ id: 1062, stream_id: 62, visibility: 'public', is_public: true, audience: 'people', title: 'Named people', duration_seconds: 900 });
        assert.deepStrictEqual([r.posted, r.why], [[], 'not public'], 'shared with named people: not public, whatever visibility says');

        quietVods.set(1063, readyVod(1063, { audience: 'people' }));
        r = await quiet.announce({ id: 1063, stream_id: 63, visibility: 'public', title: 'Shared since', duration_seconds: 900 });
        assert.deepStrictEqual([r.posted, r.why], [[], 'card link not public'], 'Media\'s detail says named people: not public');

        // Made unlisted while Media was being read: asked again right before the line goes.
        {
            const slow = createVodNotify({ db, deliver: async (b) => { quietSent.push(b); return quietSent.length; },
                recordingOf: async (id) => { unlistedIds.add(64); return readyVod(id); }, partCountOf: async () => 1, now: () => t, log: { warn() {} } });
            r = await slow.announce({ id: 1064, stream_id: 64, visibility: 'public', title: 'Hidden meanwhile', duration_seconds: 900 });
            assert.deepStrictEqual([r.posted, r.why], [[], 'unlisted'], 'made unlisted during the Media reads: no line');
        }
        assert.strictEqual(quietSent.length, 0, 'not a line in channel or global chat');

        // A listed, public one on the same notifier still goes out (the checks are not a blanket no).
        r = await quiet.announce({ id: 1065, stream_id: 65, visibility: 'public', audience: 'public', title: 'Listed', duration_seconds: 900 });
        assert.deepStrictEqual(r.posted, ['channel', 'global']);
    }

    // ── Chat's retries are asked too: a 5xx or a timeout is retried with the same key for minutes, and each attempt
    // checks the slot and the recording again right before it leaves (chat-client prepare). Only fetch and the service
    // token are stubbed: the lines go through the real chat-delivery and chat-client.
    {
        const clientPath = require.resolve('../server/chat/chat-client'); const deliveryPath = require.resolve('../server/chat/chat-delivery');
        const keptClient = require.cache[clientPath]; const keptDelivery = require.cache[deliveryPath];
        const keptUrl = process.env.OV_CHAT_INTERNAL_URL;
        delete require.cache[clientPath]; delete require.cache[deliveryPath];
        process.env.OV_CHAT_INTERNAL_URL = 'http://chat.test';
        const realDelivery = require('../server/chat/chat-delivery');
        const chatClient = require('../server/chat/chat-client');
        if (keptUrl === undefined) delete process.env.OV_CHAT_INTERNAL_URL; else process.env.OV_CHAT_INTERNAL_URL = keptUrl;
        if (keptClient) require.cache[clientPath] = keptClient; else delete require.cache[clientPath];
        if (keptDelivery) require.cache[deliveryPath] = keptDelivery; else delete require.cache[deliveryPath];
        const principal = require('../server/net/network-principal');
        const realHeaders = principal.serviceHeaders; const realConfigured = principal.configured; const realFetch = globalThis.fetch;
        const bodies = [];
        let answer = null;   // (body) → Chat's status for this attempt
        principal.serviceHeaders = async () => ({ Authorization: 'Bearer test' });
        principal.configured = () => true;
        chatClient._setRetryMs([0, 0, 0]);
        globalThis.fetch = async (url, o) => {
            const body = JSON.parse(o.body);
            bodies.push(body);
            const status = answer ? await answer(body) : 200;
            return { status, json: async () => ({ id: bodies.length }) };
        };
        // Chat's backoff timer is unref'd: this handle keeps the process alive while a retry waits (it never fires work).
        const keepAlive = setInterval(() => {}, 60000);
        const retryVods = new Map();
        const make = () => createVodNotify({ db, deliver: (b, o) => realDelivery.message(b, o),
            recordingOf: async (id) => retryVods.get(Number(id)) || readyVod(id), partCountOf: async () => 1, now: () => t, log: { warn() {} } });
        try {
            for (let i = 70; i < 75; i++) streams[i] = { id: i, user_id: 300 + i, title: `Retried ${i}`, is_nsfw: 0, is_live: 0 };
            const kinds = () => bodies.map((b) => (b.is_global ? 'global' : 'channel'));

            // Nothing changes: Chat's 503 is retried, and both lines go (the checks are not a blanket no).
            bodies.length = 0;
            answer = async () => { answer = null; return 503; };
            r = await make().announce({ id: 1070, stream_id: 70, visibility: 'public', title: 'Retried', duration_seconds: 900 });
            assert.deepStrictEqual(r.posted, ['channel', 'global']);
            assert.deepStrictEqual(kinds(), ['channel', 'channel', 'global'], 'the channel line is retried with its key');
            assert.strictEqual(bodies[0].key, bodies[1].key);

            // Chat answers 503; the slot is made unlisted before the retry: the retry and the global line send nothing.
            bodies.length = 0;
            answer = async () => { answer = null; unlistedIds.add(71); return 503; };
            r = await make().announce({ id: 1071, stream_id: 71, visibility: 'public', title: 'Unlisted before the retry', duration_seconds: 900 });
            assert.deepStrictEqual(r.posted, [], 'made unlisted before Chat\'s retry: no line');
            assert.deepStrictEqual(kinds(), ['channel'], 'only the attempt that left before the change');

            // Chat answers 503; the recording is shared with named people only before the retry (Media's detail says so).
            bodies.length = 0;
            answer = async () => { answer = null; retryVods.set(1072, readyVod(1072, { visibility: 'private', is_public: false, audience: 'people' })); return 503; };
            r = await make().announce({ id: 1072, stream_id: 72, visibility: 'public', title: 'Shared before the retry', duration_seconds: 900 });
            assert.deepStrictEqual(r.posted, [], 'shared with named people before Chat\'s retry: no line');
            assert.deepStrictEqual(kinds(), ['channel']);

            // The channel line is taken; the slot is made unlisted while Chat answered it: the global line is not sent.
            bodies.length = 0;
            answer = async () => { answer = null; unlistedIds.add(73); return 200; };
            r = await make().announce({ id: 1073, stream_id: 73, visibility: 'public', title: 'Unlisted before global', duration_seconds: 900 });
            assert.deepStrictEqual(r.posted, ['channel'], 'made unlisted before the global line: global chat hears nothing');
            assert.deepStrictEqual(kinds(), ['channel']);

            // Media fails before the retry: the read that fails is a no.
            bodies.length = 0;
            let mediaDown = false;
            const failing = createVodNotify({ db, deliver: (b, o) => realDelivery.message(b, o),
                recordingOf: async (id) => { if (mediaDown) throw new Error('Media 502'); return readyVod(id); }, partCountOf: async () => 1, now: () => t, log: { warn() {} } });
            answer = async () => { answer = null; mediaDown = true; return 503; };
            r = await failing.announce({ id: 1074, stream_id: 74, visibility: 'public', title: 'Media down before the retry', duration_seconds: 900 });
            assert.deepStrictEqual(r.posted, [], 'a failed Media read before the retry: no line');
            assert.deepStrictEqual(kinds(), ['channel']);
        } finally {
            answer = null; clearInterval(keepAlive);
            principal.serviceHeaders = realHeaders; principal.configured = realConfigured; globalThis.fetch = realFetch;
            chatClient._setRetryMs(null);
        }
    }

    // ── The service's own instance hands Chat's delivery the same check (vod-notify's default announce) ──
    {
        const realDb = require('../server/db/database');
        const media = require('../server/media-client');
        const delivery = require('../server/chat/chat-delivery');
        const kept = { s: realDb.getStreamById, u: realDb.getUserById, l: realDb.isStreamUnlisted, v: media.getVod, m: delivery.message };
        const hidden = new Set();
        const calls = [];
        realDb.getStreamById = async (id) => ({ id: Number(id), user_id: 401, title: 'Default', is_nsfw: 0, is_live: 0 });
        realDb.getUserById = async () => ({ username: 'deft' });
        realDb.isStreamUnlisted = async (id) => hidden.has(Number(id));
        media.getVod = async (id) => ({ ...readyVod(id), recording: { id: 'med_01HZZZZZZZZZZZZZZZZZZZZZZZ', state: 'closed', vod_id: Number(id), duration_ms: 900000, parts: [{ seq: 1, vod_id: Number(id) }] } });
        delivery.message = async (b, o) => {
            // Chat answered 503 to the first attempt; the slot was made unlisted before the retry.
            hidden.add(80);
            let sent = b;
            try { if (o && o.prepare) sent = await o.prepare(b); } catch { calls.push('withdrawn'); return null; }
            calls.push(sent.is_global ? 'global' : 'channel');
            return 1;
        };
        try {
            r = await require('../server/media-proxy/vod-notify').announce({ id: 1080, stream_id: 80, visibility: 'public', title: 'Default', duration_seconds: 900 });
            assert.deepStrictEqual(r.posted, [], 'the default instance passes the check to Chat\'s delivery');
            assert.deepStrictEqual(calls, ['withdrawn', 'withdrawn']);
        } finally {
            realDb.getStreamById = kept.s; realDb.getUserById = kept.u; realDb.isStreamUnlisted = kept.l; media.getVod = kept.v; delivery.message = kept.m;
        }
    }

    assert.deepStrictEqual([length(125), length(3600), length(59)], ['2 min', '1h 00m', '1 min']);
    console.log('vod-notify: channel and global lines once per recording; private, short, non-stream and 18+ (global) held back; 30-minute gap and 6 an hour');
})().catch((e) => { console.error(e); process.exit(1); });
