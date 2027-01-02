/**
 * Moments from all chats (plan idea 8): when two or more chats jump within the same 20 seconds, each against its own
 * usual, the automatic clipper has one more reason to cut, with its own plain words on the clip. Recorded rates: a
 * quiet and a loud stream, a raid, a spammer, bots, three chats at once, a relay line that comes twice and our own
 * copies coming back. Off unless LIVE_CHAT_MOMENTS=1 and the slot's own switch.
 *
 *   node --import ./test/helpers/pg-preload.mjs test/chat-moments.test.js
 */
'use strict';
const assert = require('assert');
const db = require('../server/db/database');

const utc = (ms) => new Date(ms).toISOString().slice(0, 19).replace('T', ' ');
const LABEL = { twitch: 'Twitch', kick: 'Kick', youtube: 'YT' };
let nextId = 1;
/** One stored line as Chat's read answers it: `ago` seconds before `now`. */
function line(now, ago, place, who, text, extra = {}) {
    const own = place === 'openvibe';
    return {
        id: nextId++, user_id: own ? 1000 + [...who].reduce((a, c) => a + c.charCodeAt(0), 0) : null, anon_id: null,
        username: own ? who : `[${LABEL[place] || place}] ${who}`, message: text, message_type: 'chat', stream_id: 5,
        source_platform: own ? null : place, timestamp: utc(now - ago * 1000), metadata: null, is_deleted: 0, is_filtered: 0, ...extra,
    };
}
/** A stream's usual chat: `perWindow` different people on each place in every 20 s, from `fromAgo` to `toAgo` seconds ago. */
function background(now, places, perWindow, fromAgo = 1200, toAgo = 0) {
    const rows = [];
    for (let ago = fromAgo; ago > toAgo; ago -= 20) {
        for (const p of places) {
            if (perWindow < 1) { if (Math.round(ago / 20) % Math.round(1 / perWindow) === 0) rows.push(line(now, ago - 3, p, `reg${ago % 7}${p}`, 'hi')); continue; }
            for (let i = 0; i < perWindow; i++) rows.push(line(now, ago - 1 - i, p, `${p}fan${i}`, `chatting ${i}`));
        }
    }
    return rows;
}
/** `n` different people of `place` reacting `ago` seconds ago, one second apart. */
const react = (now, ago, place, n, text = 'NO WAY', tag = '') => Array.from({ length: n }, (_, i) => line(now, ago - i, place, `${place}${tag}viewer${i}`, text));

(async () => {
    await db.initDb();
    const moments = require('../server/ai/chat-moments');
    const clipScore = require('../server/ai/clip-score');
    const NOW = Date.UTC(2027, 0, 1, 12, 0, 0);
    const quiet = () => background(NOW, ['openvibe', 'twitch', 'kick'], 0.2);
    const m = (rows, o = {}) => moments.measure(rows, { now: NOW, ...o }).moment;

    // ── A quiet stream: three people on Twitch and three here within 15 s is a moment; its own usual is tiny.
    {
        const got = m([...quiet(), ...react(NOW, 60, 'twitch', 3), ...react(NOW, 57, 'openvibe', 3)]);
        assert.ok(got, 'a quiet stream: two chats jumped');
        assert.strictEqual(got.places, 2);
        assert.strictEqual(got.people, 6);
        assert.strictEqual(got.words, 'Two chats jumped at once');
        assert.deepStrictEqual(got.jumped, ['openvibe', 'twitch']);
        assert.ok(got.chorus && got.chorus.people === 6, 'everybody said the same words');
        assert.ok(!JSON.stringify(got).includes('viewer') && !JSON.stringify(got).toLowerCase().includes('no way'), 'no name and no words of a line leave the module');
    }
    // ── A loud stream: the same six people on top of eight a window on each place is its normal noise.
    {
        const loud = background(NOW, ['openvibe', 'twitch'], 8, 600, 0);
        assert.strictEqual(m([...loud, ...react(NOW, 60, 'twitch', 3, 'NO WAY', 'x'), ...react(NOW, 57, 'openvibe', 3, 'NO WAY', 'x')]), null, 'a loud stream needs a jump against its own usual');
        // …and its own real jump (three times its usual on two places) counts as much as the quiet one's.
        const got = m([...loud, ...react(NOW, 60, 'twitch', 24, 'NO WAY', 'x'), ...react(NOW, 58, 'openvibe', 24, 'NO WAY', 'x')]);
        assert.ok(got && got.places === 2, 'a loud stream jumps at three times its own usual');
    }
    // ── The remembered usual holds when the read itself is short (a busy chat's 500 lines span only minutes).
    assert.strictEqual(m([...react(NOW, 60, 'twitch', 3), ...react(NOW, 57, 'openvibe', 3)], { usual: { twitch: 8, openvibe: 8 } }), null, 'the remembered usual is used');

    // ── Three chats at once: the words, and the moment begins before the first reaction (people react late).
    {
        const rows = [...quiet(), ...react(NOW, 40, 'kick', 3, 'W'), ...react(NOW, 38, 'twitch', 3, 'KEKW'), ...react(NOW, 35, 'openvibe', 3, 'lol')];
        const got = m(rows);
        assert.ok(got);
        assert.strictEqual(got.places, 3);
        assert.strictEqual(got.words, 'Three chats jumped at once');
        assert.strictEqual(got.at, NOW - 40_000, 'the first reaction of the jump');
        assert.strictEqual(got.startAt, NOW - 40_000 - moments.LEAD_MS, 'the moment starts a few seconds before it');
        assert.strictEqual(got.chorus, null, 'different words: no chorus');
        const four = m([...rows, ...react(NOW, 37, 'youtube', 3, 'KEKW')]);
        assert.strictEqual(four.words, 'Four chats jumped at once');
        assert.deepStrictEqual(four.chorus, { people: 6, share: 0.5 }, 'six of twelve saying KEKW is a chorus');
        // Places that jump 40 s apart are not at once.
        assert.strictEqual(m([...quiet(), ...react(NOW, 100, 'kick', 3), ...react(NOW, 40, 'twitch', 3)]), null, 'not within the same 20 seconds');
    }
    // ── A raid: thirty new people on Twitch alone, all saying the same thing, is one place.
    assert.strictEqual(m([...quiet(), ...react(NOW, 50, 'twitch', 30, 'raid hype'), ...react(NOW, 45, 'openvibe', 1)]), null, 'a raid on one platform is not several chats');
    // ── A spammer: forty lines from one person on Kick are one person.
    {
        const spam = Array.from({ length: 40 }, (_, i) => line(NOW, 50 - i * 0.4, 'kick', 'spammer', `BUY FOLLOWERS ${i}`));
        assert.strictEqual(m([...quiet(), ...spam, ...react(NOW, 48, 'openvibe', 3)]), null, 'one person typing much never counts');
    }
    // ── Bots: known bot names, Live's AI viewers and a bot flag never count, however many lines they write.
    {
        const bots = [
            ...['Nightbot', 'StreamElements', 'Moobot'].map((b, i) => line(NOW, 50 - i, 'twitch', b, '!discord')),
            line(NOW, 49, 'twitch', 'realperson', 'omg'),
            ...Array.from({ length: 5 }, (_, i) => line(NOW, 48 - i, 'openvibe', `aiviewer${i}`, 'so cool', { source_platform: 'ai' })),
            ...Array.from({ length: 5 }, (_, i) => line(NOW, 47 - i, 'kick', `helper${i}`, 'so cool', { metadata: JSON.stringify({ bot: true }) })),
        ];
        assert.strictEqual(m([...quiet(), ...bots, ...react(NOW, 48, 'youtube', 3)]), null, 'bots and AI viewers are not people');
        // The streamer's own lines are not a reaction either.
        const own = react(NOW, 48, 'openvibe', 3);
        const owner = own[0].user_id;
        for (const r of own) r.user_id = owner;
        assert.strictEqual(m([...quiet(), ...react(NOW, 50, 'twitch', 3), ...own, ...react(NOW, 47, 'openvibe', 1)], { ownerId: owner }), null, 'the streamer typing is not the crowd');
    }
    // ── A relay line that comes twice is one line; our own copy coming back from another place is none.
    {
        const tw = react(NOW, 50, 'twitch', 3, 'GG');
        const twice = tw.map((r) => ({ ...r, id: nextId++, timestamp: utc(Date.parse(r.timestamp + 'Z') + 1000) }));
        const got = m([...quiet(), ...tw, ...twice, ...react(NOW, 48, 'openvibe', 3)]);
        assert.ok(got);
        assert.strictEqual(got.lines, 6, 'each relay copy counts once');
        // Two real people on Twitch, and Twitch carries our copies of the OpenVibe lines ("name: words"): not three.
        const here = react(NOW, 50, 'openvibe', 3, 'what was that');
        const copies = here.map((r, i) => line(NOW, 47 - i, 'twitch', 'openvibe_relay', `${r.username}: what was that`));
        const rows = [...quiet(), ...here, ...react(NOW, 49, 'twitch', 2, 'huh'), ...copies];
        assert.strictEqual(m(rows), null, 'our own copies never count as a second place');
        assert.strictEqual(moments.clean(copies.concat(here)).filter((l) => l.place === 'twitch').length, 0, 'the copies are left out');
    }

    // ── clip-score: several chats are one more reason, and evidence the spike alone is not.
    {
        const base = { spike: { peak: 8, avg: 4 }, chatters: 6, sounds: [], speechWords: 0, ai: { clip: true } };
        assert.strictEqual(clipScore.score(base).verdict, 'skip', 'a weak spike alone is no clip');
        assert.deepStrictEqual(clipScore.score({ ...base, chats: null }), clipScore.score(base), 'without a moment nothing changes');
        const rated = clipScore.score({ ...base, chats: { places: 3, people: 9, chorus: null, words: 'Three chats jumped at once' } });
        assert.notStrictEqual(rated.verdict, 'skip', 'three chats at once is a moment');
        assert.ok(rated.reasons.includes('Three chats jumped at once'));
        const two = clipScore.score({ ...base, chats: { places: 2, people: 6, words: 'Two chats jumped at once' } });
        assert.ok(rated.score > two.score, 'more places weigh more');
        assert.strictEqual(clipScore.score({ ...base, chats: { places: 3, people: 9 }, ai: { clip: false } }).verdict, 'skip', "the AI's no is still a veto");
    }

    // ── The switches: off by default on the server and on each slot; nothing is read while off.
    const chatReads = require('../server/chat/chat-reads');
    let reads = 0;
    let rowsNow = () => [];
    chatReads.recentStreamLines = async () => { reads++; return rowsNow(); };
    const threeNow = () => { const now = Date.now(); return [...background(now, ['openvibe', 'twitch', 'kick'], 0.2), ...react(now, 40, 'kick', 3, 'W'), ...react(now, 38, 'twitch', 4, 'KEKW'), ...react(now, 35, 'openvibe', 3, 'lol')]; };
    rowsNow = threeNow;
    delete process.env.LIVE_CHAT_MOMENTS;
    assert.strictEqual(await moments.forStream({ id: 5, user_id: 3, chat_moments: true }), null, 'off without the server switch');
    process.env.LIVE_CHAT_MOMENTS = '1';
    assert.strictEqual(await moments.forStream({ id: 5, user_id: 3, chat_moments: false }), null, "off until the streamer's switch");
    assert.strictEqual(await moments.forStream({ id: 5, user_id: 3, chat_moments: true, unlisted: true }), null, 'never an unlisted stream');
    assert.strictEqual(reads, 0, 'nothing is read while off');
    assert.strictEqual((await moments.forStream({ id: 5, user_id: 3, chat_moments: true })).places, 3, 'both on: the moment');
    assert.strictEqual(reads, 1);
    moments._reset();

    // ── The live clipper: no chat spike, three chats jumped → a clip with its own words, under the same caps.
    const media = require('../server/media-client');
    const recorder = require('../server/streaming/recorder');
    const ai = require('../server/ai/ai-analysis');
    const created = [];
    media.createClip = async (body) => { created.push(body); return { id: 700 + created.length }; };
    recorder.getActiveRecording = () => ({ vodId: 61, startedAt: Date.now() - 100_000 });
    chatReads.liveChatBuckets = async () => [2, 2, 3, 2].map((count) => ({ count, tsEpoch: Math.floor(Date.now() / 1000) }));
    chatReads.recentChatText = async () => [];
    chatReads.recentChatters = async () => 10;
    ai.isEnabled = async () => true;
    ai.bulkWithinBudget = async () => true;
    require('../server/ai/ai-service').structured = async () => ({ clip: true, title: '', desc: 'The streamer drops the cake' });
    let clipsAllowed = true;
    db.isStreamClipRecordingEnabled = async () => clipsAllowed;
    await db.setState('auto_clip_log', '[]');
    await require('../server/ai/moment-registry')._clear();
    require('../server/ai/moment-registry')._reset();
    const autoClip = require('../server/ai/auto-clip-job');
    const started = utc(Date.now() - 3600_000);
    const live = (extra) => ({ id: 5, user_id: 3, started_at: started, title: 'Cake day', chat_moments: true, ...extra });

    clipsAllowed = false;
    reads = 0;
    await autoClip._internals.checkLiveStream(live());
    assert.strictEqual(created.length, 0, 'never a clip of a stream with clips off');
    assert.strictEqual(reads, 0, 'its chat is not even read');
    clipsAllowed = true;
    await autoClip._internals.checkLiveStream(live({ chat_moments: false }));
    assert.strictEqual(created.length, 0, 'the slot switch off: a flat chat is no clip, as before');

    await autoClip._internals.checkLiveStream(live());
    assert.strictEqual(created.length, 1, 'three chats at once cut a clip');
    assert.strictEqual(created[0].title, 'Three chats jumped at once', 'its own plain words');
    assert.strictEqual(created[0].description, 'Three chats jumped at once. The streamer drops the cake');
    assert.strictEqual(created[0].auto_generated, true);
    // The recording started 100 s ago; the first reaction was 40 s ago, the moment 6 s before it, the cut 16 s before that.
    assert.ok(Math.abs(created[0].start_s - (100 - 46 - 16)) <= 2, `the clip starts before the jump (${created[0].start_s})`);
    assert.strictEqual(JSON.parse(await db.getState('auto_clip_log'))[0].chats, 3);
    await autoClip._internals.checkLiveStream(live());
    assert.strictEqual(created.length, 1, 'the same spacing and caps as every automatic clip');
    delete process.env.LIVE_CHAT_MOMENTS;

    console.log('✅ chat-moments: quiet and loud streams, raid, spammer, bots, three chats, relay copies, switches and the live clipper');
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
