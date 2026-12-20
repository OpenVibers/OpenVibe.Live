'use strict';
/**
 * Bounded real-chat style source for AI viewers (plan-ai-viewers-1219, "Style from the real channel").
 * Owner, 12-19: "the entire AI viewer system needs to be completely recoded and made more realistic
 * and not less spammy and more reactiony, and also like use all the AI features and analysis and
 * transcriptions and all the other data together."
 *
 * Covers: current public broadcast resolution/scoping, last-60-second window, every ineligible-row
 * exclusion (donation/system/other stream/owner/bot/AI/Vibe/deleted/hidden/redacted/expired/
 * opted-out/missing identity), two-versus-three distinct eligible viewers, plain-string output,
 * bounds/cleaning/order, and cache freshness/expiry/error/empty/in-flight invalidation/late-read
 * ordering, fetch-start TTL, LRU bound and normalized-only storage.
 */
require('./helpers/no-db-guard.js');
const assert = require('assert');
const { normalizeStyleRows, createStyleSource, MAX_ROWS, MAX_CHARS } = require('../server/ai/viewers/style-source');

const NOW = 1_800_000_000_000;
const WINDOW = 60_000;
const CHANNEL = 42;
const STREAM = 700;
const LIVE = { id: STREAM, user_id: CHANNEL, is_live: 1, visibility: 'public' };
const sqlTs = (ms) => new Date(ms).toISOString().slice(0, 19).replace('T', ' ');
const isoTs = (ms) => new Date(ms).toISOString();
const deferred = () => {
    let resolve;
    let reject;
    const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
    return { promise, resolve, reject };
};
const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
async function waitFor(predicate, label) {
    for (let i = 0; i < 100; i++) {
        if (predicate()) return;
        await tick();
    }
    assert.fail(`timed out waiting for ${label}`);
}

let nextId = 0;
function row(over = {}) {
    nextId += 1;
    return {
        id: over.id ?? nextId,
        stream_id: STREAM,
        channel_user_id: CHANNEL,
        user_id: 101,
        username: 'alice',
        message: 'hello there',
        message_type: 'chat',
        source_platform: null,
        timestamp: sqlTs(NOW - 5_000),
        ...over,
    };
}
function threeRows(now = NOW, messages = ['first line', 'second line', 'third line']) {
    return [
        row({ id: 1, user_id: 101, username: 'alice', message: messages[0], timestamp: sqlTs(now - 3_000) }),
        row({ id: 2, user_id: 102, username: 'bob', message: messages[1], timestamp: sqlTs(now - 2_000) }),
        row({ id: 3, user_id: 103, username: 'carol', message: messages[2], timestamp: sqlTs(now - 1_000) }),
    ];
}
function threeRowsFor(channelId, streamId, now = NOW, messages = ['one', 'two', 'three']) {
    return messages.map((message, i) => ({
        id: streamId * 10 + i + 1,
        stream_id: streamId,
        channel_user_id: channelId,
        user_id: 101 + i,
        username: `viewer${i + 1}`,
        message,
        message_type: 'chat',
        timestamp: sqlTs(now - (3 - i) * 1_000),
    }));
}
function norm(rows, opts = {}) {
    return normalizeStyleRows(rows, { now: NOW, channelUserId: CHANNEL, ownerId: CHANNEL, streamId: STREAM, ...opts });
}

function harness({ broadcast = LIVE, read, ttlMs = 100, opts = {} } = {}) {
    let clock = NOW;
    let liveBroadcast = broadcast;
    let derivation = true;
    let impl = read || (async () => threeRows(clock));
    const readCalls = [];
    const broadcastCalls = [];
    const source = createStyleSource({
        ttlMs,
        maxChannels: 100,
        now: () => clock,
        resolveBroadcast: async (id) => {
            broadcastCalls.push(id);
            return typeof liveBroadcast === 'function' ? await liveBroadcast(id, clock) : liveBroadcast;
        },
        isAiDerivationEnabled: async () => derivation,
        readMessages: async (query, context) => {
            readCalls.push({ query, context, clock });
            return await impl(query, context, clock);
        },
        ...opts,
    });
    return {
        source,
        readCalls,
        broadcastCalls,
        now: () => clock,
        advance(ms) { clock += ms; },
        setClock(value) { clock = value; },
        setBroadcast(value) { liveBroadcast = value; },
        setRead(fn) { impl = fn; },
        setDerivation(value) { derivation = value; },
    };
}

async function main() {
    const failures = [];
    async function check(name, fn) {
        try {
            await fn();
        } catch (err) {
            failures.push({ name, message: String((err && err.message) || err).split('\n')[0] });
        }
    }

    // ── normalizeStyleRows: public/public-stream visibility and eligibility ───
    await check('normalize: three eligible viewers produce cleaned plain strings oldest->newest', () => {
        const input = [
            row({ id: 3, user_id: 103, username: 'carol', message: '  third\n line\u0007 ', timestamp: sqlTs(NOW - 1_000) }),
            row({ id: 1, user_id: 101, username: 'alice', message: 'first   line', timestamp: sqlTs(NOW - 3_000) }),
            row({ id: 2, user_id: 102, username: 'bob', message: 'second\tline', timestamp: sqlTs(NOW - 2_000) }),
        ];
        const out = norm(input);
        assert.deepStrictEqual(out, ['first line', 'second line', 'third line']);
        assert.ok(out.every((line) => typeof line === 'string'));
        assert.ok(out.every((line) => !/alice|bob|carol|101|102|103/.test(line)), 'usernames and ids never leak');
    });

    await check('normalize: fewer than 3 distinct eligible viewers returns [] even with many rows', () => {
        const twoViewers = [
            row({ id: 1, user_id: 101, message: 'a1', timestamp: sqlTs(NOW - 5_000) }),
            row({ id: 2, user_id: 101, message: 'a2', timestamp: sqlTs(NOW - 4_000) }),
            row({ id: 3, user_id: 102, message: 'b1', timestamp: sqlTs(NOW - 3_000) }),
            row({ id: 4, user_id: 102, message: 'b2', timestamp: sqlTs(NOW - 2_000) }),
            row({ id: 5, user_id: 102, message: 'b3', timestamp: sqlTs(NOW - 1_000) }),
        ];
        assert.deepStrictEqual(norm(twoViewers), [], 'two distinct viewers do not unlock style rows');
        const repeated = [
            row({ id: 10, user_id: 101, message: 'one', timestamp: sqlTs(NOW - 3_000) }),
            row({ id: 11, user_id: 101, message: 'two', timestamp: sqlTs(NOW - 2_000) }),
            row({ id: 12, user_id: 101, message: 'three', timestamp: sqlTs(NOW - 1_000) }),
        ];
        assert.deepStrictEqual(norm(repeated), [], 'one repeated viewer does not count as three');
        assert.deepStrictEqual(norm(threeRows()), ['first line', 'second line', 'third line'], 'three viewers unlock rows');
        assert.deepStrictEqual(norm([
            ...twoViewers,
            row({ id: 6, user_id: 103, message: 'c1', timestamp: sqlTs(NOW - 500) }),
        ]), ['a1', 'a2', 'b1', 'b2', 'b3', 'c1'], 'same viewers repeated plus third returns all eligible lines');
    });

    await check('normalize: excludes donation/system/command/other types and other streams/channels', () => {
        const two = threeRows().slice(0, 2);
        const badTypes = ['donation', 'system', 'command', 'tts', 'soundboard', 'clip', 'mod', 'Chat', undefined]
            .map((messageType, i) => row({ id: 20 + i, user_id: 200 + i, message: `bad-${i}`, message_type: messageType }));
        assert.deepStrictEqual(norm([...two, ...badTypes]), [], 'non-chat types and missing type never count toward 3');
        const otherStream = row({ id: 40, user_id: 201, message: 'other stream', stream_id: 999 });
        const otherChannel = row({ id: 41, user_id: 202, message: 'other channel', channel_user_id: 88 });
        assert.deepStrictEqual(norm([...two, otherStream, otherChannel]), [], 'other broadcasts/channels never count');
        const mixed = [...threeRows(), ...badTypes.slice(0, 3), otherStream, otherChannel];
        assert.deepStrictEqual(norm(mixed), ['first line', 'second line', 'third line']);
    });

    await check('normalize: excludes owner/broadcaster rows by id, role, badges and flags', () => {
        const two = threeRowsFor(CHANNEL, STREAM).slice(0, 2).map((r) => ({ ...r, user_id: r.user_id }));
        const base = [
            { ...two[0], message: 'allowed one', timestamp: sqlTs(NOW - 3_000) },
            { ...two[1], message: 'allowed two', timestamp: sqlTs(NOW - 2_000) },
        ];
        const excluded = [
            row({ id: 50, user_id: CHANNEL, message: 'owner id', username: 'streamer' }),
            row({ id: 51, user_id: 301, role: 'streamer', message: 'role streamer' }),
            row({ id: 52, user_id: 302, role: 'owner', message: 'role owner' }),
            row({ id: 53, user_id: 303, role: 'broadcaster', message: 'role broadcaster' }),
            row({ id: 54, user_id: 304, role: 'host', message: 'role host' }),
            row({ id: 55, user_id: 305, badges: ['user', 'owner'], message: 'badge owner' }),
            row({ id: 56, user_id: 306, is_streamer: 1, message: 'flag streamer' }),
            row({ id: 57, user_id: 307, frame: { role: 'streamer' }, message: 'frame role' }),
            row({ id: 58, user_id: 308, metadata: { badges: ['broadcaster'] }, message: 'meta badge' }),
        ];
        assert.deepStrictEqual(norm([...base, ...excluded]), [], 'owner/broadcaster rows do not count toward 3');
        assert.deepStrictEqual(norm([...threeRows(), ...excluded]), ['first line', 'second line', 'third line']);
    });

    await check('normalize: excludes bots/AI/Vibe assistant rows and botNames', () => {
        const two = threeRows().slice(0, 2);
        const excluded = [
            row({ id: 60, user_id: 401, is_ai: true, message: 'is_ai' }),
            row({ id: 61, user_id: 402, is_bot: 1, message: 'is_bot' }),
            row({ id: 62, user_id: 403, isBot: 'true', message: 'isBot' }),
            row({ id: 63, user_id: 404, is_ai_viewer: 1, message: 'is_ai_viewer' }),
            row({ id: 64, user_id: 405, fromAi: '1', message: 'fromAi' }),
            row({ id: 65, user_id: 406, source_platform: 'ai', message: 'source_platform ai' }),
            row({ id: 66, user_id: 407, origin: 'ai', message: 'origin ai' }),
            row({ id: 67, user_id: 468, kind: 'ai', message: 'kind ai' }),
            row({ id: 68, user_id: 409, frame: { is_ai: true }, message: 'frame ai' }),
            row({ id: 69, user_id: 410, metadata: { bot: 1, source: 'vibe-voice' }, message: 'metadata bot' }),
            row({ id: 70, user_id: 411, username: 'ReLaYbOt', message: 'named bot' }),
            row({ id: 71, user_id: 412, username: 'Vibe', message: 'assistant reply' }),
            row({ id: 72, user_id: 413, username: 'vibe', source_platform: 'ai', message: 'assistant reply 2' }),
        ];
        assert.deepStrictEqual(norm([...two, ...excluded], { botNames: ['relaybot'] }), [], 'AI/bot/Vibe rows never count toward 3');
        assert.deepStrictEqual(norm([...threeRows(), ...excluded], { botNames: new Set(['ReLaYbOt']) }),
            ['first line', 'second line', 'third line']);
        assert.deepStrictEqual(norm([
            ...two,
            row({ id: 73, user_id: 414, username: 'Someone', message: 'named bot set' }),
        ], { botNames: new Set(['someone']) }), [], 'botNames is case-insensitive and accepts a Set');
    });

    await check('normalize: excludes deleted/hidden/removed/redacted/moderation-hidden/filtered rows', () => {
        const two = threeRows().slice(0, 2);
        const excluded = [
            row({ id: 80, user_id: 501, deleted: true, message: 'deleted' }),
            row({ id: 81, user_id: 502, is_deleted: 1, message: 'is_deleted' }),
            row({ id: 82, user_id: 503, deleted_at: sqlTs(NOW - 1_000), message: 'deleted_at' }),
            row({ id: 83, user_id: 504, hidden: true, message: 'hidden' }),
            row({ id: 84, user_id: 505, is_hidden: 1, message: 'is_hidden' }),
            row({ id: 85, user_id: 506, removed: true, message: 'removed' }),
            row({ id: 86, user_id: 507, removed_at: sqlTs(NOW - 1_000), message: 'removed_at' }),
            row({ id: 87, user_id: 508, redacted: true, message: 'redacted' }),
            row({ id: 88, user_id: 509, redacted_at: sqlTs(NOW - 1_000), message: 'redacted_at' }),
            row({ id: 89, user_id: 510, moderation_hidden: 1, message: 'moderation_hidden' }),
            row({ id: 90, user_id: 511, is_filtered: 1, message: 'is_filtered' }),
            row({ id: 91, user_id: 512, frame: { filtered: true }, message: 'frame filtered' }),
            row({ id: 92, user_id: 513, metadata: { hidden: true }, message: 'meta hidden' }),
            row({ id: 93, user_id: 514, status: 'hidden', message: 'status hidden' }),
            row({ id: 94, user_id: 515, is_visible: false, message: 'not visible' }),
            row({ id: 95, user_id: 516, system: 1, message: 'system flag' }),
        ];
        assert.deepStrictEqual(norm([...two, ...excluded]), [], 'deleted/hidden rows never count toward 3');
        assert.deepStrictEqual(norm([...threeRows(), ...excluded]), ['first line', 'second line', 'third line']);
    });

    await check('normalize: excludes expired rows but keeps a live future auto-delete', () => {
        const two = threeRows().slice(0, 2);
        const excluded = [
            row({ id: 100, user_id: 601, expired: true, message: 'expired flag' }),
            row({ id: 101, user_id: 602, is_expired: 1, message: 'is_expired' }),
            row({ id: 102, user_id: 603, auto_delete_at: sqlTs(NOW - 1_000), message: 'auto past' }),
            row({ id: 103, user_id: 604, auto_delete_at: sqlTs(NOW), message: 'auto now' }),
            row({ id: 104, user_id: 605, auto_delete_at: 'not-a-time', message: 'auto invalid' }),
            row({ id: 105, user_id: 606, expires_at: isoTs(NOW - 100), message: 'expires past' }),
            row({ id: 106, user_id: 607, frame: { expired: true }, message: 'frame expired' }),
            row({ id: 107, user_id: 608, metadata: { expires_at: sqlTs(NOW - 1) }, message: 'meta expired' }),
        ];
        assert.deepStrictEqual(norm([...two, ...excluded]), [], 'expired rows never count toward 3');
        const future = row({ id: 108, user_id: 609, auto_delete_at: isoTs(NOW + 30_000), message: 'future expiry', timestamp: sqlTs(NOW - 1_000) });
        assert.deepStrictEqual(norm([...two, future]), ['first line', 'second line', 'future expiry']);
        assert.deepStrictEqual(norm([...threeRows(), ...excluded]), ['first line', 'second line', 'third line']);
    });

    await check('normalize: excludes opted-out rows/predicate/set and channel derivation opt-out', () => {
        const two = threeRows().slice(0, 2);
        const excluded = [
            row({ id: 110, user_id: 701, opted_out: true, message: 'opted_out' }),
            row({ id: 111, user_id: 702, is_opted_out: 1, message: 'is_opted_out' }),
            row({ id: 112, user_id: 703, optOut: '1', message: 'optOut' }),
            row({ id: 113, user_id: 704, ai_opt_out: true, message: 'ai_opt_out' }),
            row({ id: 114, user_id: 705, metadata: { do_not_train: true }, message: 'meta opt out' }),
            row({ id: 115, user_id: 706, opted_out_at: sqlTs(NOW - 1000), message: 'opt out at' }),
        ];
        assert.deepStrictEqual(norm([...two, ...excluded]), [], 'row opt-out flags never count toward 3');
        const third = row({ id: 116, user_id: 104, message: 'third viewer' });
        const seen = [];
        assert.deepStrictEqual(norm([...two, third], {
            isOptedOut(viewerKey) { seen.push(viewerKey); return viewerKey === 'u:104'; },
        }), [], 'isOptedOut excludes a viewer from the 3-viewer threshold');
        assert.deepStrictEqual(seen.sort(), ['u:101', 'u:102', 'u:104']);
        assert.deepStrictEqual(norm([...two, third], { optedOut: new Set(['u:104']) }), []);
        assert.deepStrictEqual(norm([...two, third], { aiDerivationEnabled: false }), [], 'channel AI opt-out returns []');
    });

    await check('normalize: missing/ambiguous viewer identity is excluded; anon/relay stable ids count', () => {
        const two = threeRows().slice(0, 2);
        const noId = [
            row({ id: 120, user_id: undefined, anon_id: null, username: 'barename', message: 'no id' }),
            row({ id: 121, user_id: 0, username: 'zero', message: 'zero id' }),
            row({ id: 122, user_id: -5, username: 'negative', message: 'negative id' }),
            row({ id: 123, user_id: 'abc', username: 'stringid', message: 'bad string id' }),
            row({ id: 124, user_id: null, anon_id: '   ', username: 'blankanon', message: 'blank anon' }),
            row({ id: 125, user_id: null, anon_id: null, source_platform: null, username: 'onlyname', message: 'bare username' }),
            row({ id: 131, user_id: 105, anon_id: 'anon999', username: 'both', message: 'ambiguous both ids' }),
            row({ id: 132, user_id: 105, userId: 106, username: 'two ids', message: 'ambiguous conflicting ids' }),
            'raw string row',
        ];
        assert.deepStrictEqual(norm([...two, ...noId]), [], 'missing/ambiguous identity never counts toward 3');
        const anon = row({ id: 126, user_id: null, anon_id: 'anon1234', username: 'anon1234', message: 'anon line', timestamp: sqlTs(NOW - 1_000) });
        assert.deepStrictEqual(norm([...two, anon]), ['first line', 'second line', 'anon line']);
        const relay = row({ id: 127, user_id: null, anon_id: null, source_platform: 'twitch', username: '[Twitch] CoolViewer', message: 'relay line', timestamp: sqlTs(NOW - 1_000) });
        assert.deepStrictEqual(norm([...two, relay]), ['first line', 'second line', 'relay line']);
        const sameRelayAgain = row({ id: 128, user_id: null, anon_id: null, source_platform: 'twitch', username: 'coolviewer', message: 'relay again', timestamp: sqlTs(NOW - 500) });
        assert.deepStrictEqual(norm([...two, relay, sameRelayAgain]), ['first line', 'second line', 'relay line', 'relay again']);
        assert.deepStrictEqual(norm([two[0], relay, sameRelayAgain]), [], 'same relay handle counts once');
        const sameUsernameDifferentIds = [
            ...two,
            row({ id: 129, user_id: 104, username: 'alice', message: 'same name other user', timestamp: sqlTs(NOW - 1_000) }),
        ];
        assert.deepStrictEqual(norm(sameUsernameDifferentIds), ['first line', 'second line', 'same name other user'],
            'distinct stable user ids count even if usernames match');
        const sameViewerAliases = [
            ...two,
            row({ id: 130, user_id: '101', username: 'other', message: 'dup user' }),
        ];
        assert.deepStrictEqual(norm(sameViewerAliases), [], 'numeric string id resolves to the same viewer');
    });

    await check('normalize: timestamp parsing, inclusive last-60s window, no future/missing timestamps', () => {
        assert.strictEqual(WINDOW, 60_000);
        const sql = row({ id: 140, user_id: 801, message: 'sql ts', timestamp: sqlTs(NOW - 10_000) });
        const iso = row({ id: 141, user_id: 802, message: 'iso ts', timestamp: isoTs(NOW - 9_000) });
        const numeric = row({ id: 142, user_id: 803, message: 'numeric ts', timestamp: NOW - 8_000 });
        const numericString = row({ id: 143, user_id: 804, message: 'numeric string ts', timestamp: String(NOW - 7_000) });
        assert.deepStrictEqual(norm([sql, iso, numeric, numericString]), ['sql ts', 'iso ts', 'numeric ts', 'numeric string ts']);
        const two = [sql, iso];
        const atFloor = row({ id: 144, user_id: 805, message: 'at floor', timestamp: NOW - WINDOW });
        const belowFloor = row({ id: 145, user_id: 806, message: 'below floor', timestamp: NOW - WINDOW - 1 });
        const atNow = row({ id: 146, user_id: 807, message: 'at now', timestamp: NOW });
        const future = row({ id: 147, user_id: 808, message: 'future', timestamp: NOW + 1 });
        const missing = row({ id: 148, user_id: 809, message: 'missing ts', timestamp: undefined });
        const invalid = row({ id: 149, user_id: 810, message: 'invalid ts', timestamp: 'not a timestamp' });
        assert.deepStrictEqual(norm([...two, atFloor]), ['at floor', 'sql ts', 'iso ts'], 'lower boundary inclusive');
        assert.deepStrictEqual(norm([...two, belowFloor]), [], 'older than window excluded');
        assert.deepStrictEqual(norm([...two, atNow]), ['sql ts', 'iso ts', 'at now'], 'upper boundary inclusive');
        assert.deepStrictEqual(norm([...two, future]), [], 'future rows excluded');
        assert.deepStrictEqual(norm([...two, missing]), [], 'missing timestamp excluded');
        assert.deepStrictEqual(norm([...two, invalid]), [], 'invalid timestamp excluded');
        const oldAtNow = row({ id: 150, user_id: 811, message: 'old at now', timestamp: NOW - WINDOW - 1 });
        assert.deepStrictEqual(norm([oldAtNow], { now: NOW - 1000, windowMs: 60_000 }), [], 'shifted window still needs 3 viewers');
        const threeOld = [
            oldAtNow,
            row({ id: 151, user_id: 812, message: 'old two', timestamp: NOW - WINDOW - 2 }),
            row({ id: 152, user_id: 813, message: 'old three', timestamp: NOW - WINDOW - 3 }),
        ];
        assert.deepStrictEqual(norm(threeOld, { now: NOW }), [], 'window is relative to supplied now');
        assert.deepStrictEqual(norm(threeOld, { now: NOW - 1000, windowMs: 60_000 }), ['old three', 'old two', 'old at now'], 'window moves with now()');
        assert.deepStrictEqual(norm([...two, row({ id: 151, user_id: 812, message: '61s old', timestamp: sqlTs(NOW - 61_000) })], { windowMs: 999_999 }), [],
            'windowMs is capped at 60s');
        assert.deepStrictEqual(norm([...two, row({ id: 152, user_id: 813, message: '31s old', timestamp: sqlTs(NOW - 31_000) })], { windowMs: 30_000 }), [],
            'shorter windowMs option is honored');
    });

    await check('normalize: cleaning, maxChars, maxRows, caps and timestamp ordering are bounded', () => {
        const clean = norm([
            row({ id: 160, user_id: 901, message: '  one   two\tthree\nfour\u0000five\u001f ', timestamp: sqlTs(NOW - 3_000) }),
            row({ id: 161, user_id: 902, message: 'six', timestamp: sqlTs(NOW - 2_000) }),
            row({ id: 162, user_id: 903, message: 'seven', timestamp: sqlTs(NOW - 1_000) }),
        ]);
        assert.deepStrictEqual(clean, ['one two three four five', 'six', 'seven']);
        const chars = norm([
            row({ id: 163, user_id: 901, message: 'a'.repeat(10), timestamp: sqlTs(NOW - 4_000) }),
            row({ id: 164, user_id: 902, message: 'b'.repeat(11), timestamp: sqlTs(NOW - 3_000) }),
            row({ id: 165, user_id: 903, message: 'c', timestamp: sqlTs(NOW - 2_000) }),
            row({ id: 166, user_id: 904, message: 'd', timestamp: sqlTs(NOW - 1_000) }),
        ], { maxChars: 10 });
        assert.deepStrictEqual(chars, ['a'.repeat(10), 'c', 'd'], 'maxChars skips text longer than the bound');
        assert.deepStrictEqual(norm([
            row({ id: 167, user_id: 901, message: 'a'.repeat(500), timestamp: sqlTs(NOW - 3_000) }),
            row({ id: 168, user_id: 902, message: 'b'.repeat(501), timestamp: sqlTs(NOW - 2_000) }),
            row({ id: 169, user_id: 903, message: 'c', timestamp: sqlTs(NOW - 1_000) }),
            row({ id: 170, user_id: 904, message: 'd', timestamp: sqlTs(NOW - 500) }),
        ]), ['a'.repeat(500), 'c', 'd'], 'default maxChars is 500');
        assert.strictEqual(norm([
            row({ id: 171, user_id: 901, message: 'x'.repeat(501), timestamp: sqlTs(NOW - 3_000) }),
            row({ id: 172, user_id: 902, message: 'y', timestamp: sqlTs(NOW - 2_000) }),
            row({ id: 173, user_id: 903, message: 'z', timestamp: sqlTs(NOW - 1_000) }),
            row({ id: 174, user_id: 904, message: 'w', timestamp: sqlTs(NOW - 500) }),
        ]).length, 3, 'overlong row dropped and its viewer does not count');
        assert.strictEqual(MAX_CHARS, 500);
        assert.strictEqual(MAX_ROWS, 2000);
        const many = Array.from({ length: 10 }, (_, i) => row({
            id: i + 1,
            user_id: 910 + (i % 3),
            message: `m${i + 1}`,
            timestamp: sqlTs(NOW - (10 - i) * 1_000),
        }));
        assert.deepStrictEqual(norm(many, { maxRows: 3 }), ['m8', 'm9', 'm10'], 'maxRows keeps newest in chronological order');
        assert.deepStrictEqual(norm([
            row({ id: 180, user_id: 101, message: 'last by ts but first id', timestamp: sqlTs(NOW - 1_000), id: 1 }),
            row({ id: 2, user_id: 102, message: 'first by ts', timestamp: sqlTs(NOW - 3_000) }),
            row({ id: 3, user_id: 103, message: 'middle by ts', timestamp: sqlTs(NOW - 2_000) }),
        ]), ['first by ts', 'middle by ts', 'last by ts but first id'], 'timestamps order oldest->newest');
        const capped = norm(Array.from({ length: 2100 }, (_, i) => row({
            id: i + 1,
            user_id: 920 + (i % 3),
            message: `n${i + 1}`,
            timestamp: sqlTs(NOW - 59_000 + i),
        })), { maxRows: 9999 });
        assert.strictEqual(capped.length, 2000, 'maxRows capped at 2000');
        assert.strictEqual(capped[0], 'n101');
        assert.strictEqual(capped[capped.length - 1], 'n2100');
        const cappedChars = norm([
            row({ id: 181, user_id: 101, message: 'y'.repeat(600), timestamp: sqlTs(NOW - 4_000) }),
            row({ id: 182, user_id: 102, message: 'ok', timestamp: sqlTs(NOW - 3_000) }),
            row({ id: 183, user_id: 103, message: 'ok2', timestamp: sqlTs(NOW - 2_000) }),
            row({ id: 184, user_id: 104, message: 'ok3', timestamp: sqlTs(NOW - 1_000) }),
        ], { maxChars: 9999 });
        assert.strictEqual(cappedChars.length, 3, 'maxChars capped at the 500 style bound');
    });

    // ── createStyleSource: current public broadcast + stream-scoped read ──────
    await check('source: no/private/unlisted/ended/not-live/wrong-owner/agent broadcast reads nothing and returns []', async () => {
        const badBroadcasts = [
            null,
            { ...LIVE, visibility: 'private' },
            { ...LIVE, visibility: 'unlisted' },
            { ...LIVE, private: true },
            { ...LIVE, unlisted: true },
            { ...LIVE, is_public: 0 },
            { ...LIVE, listed: false },
            { ...LIVE, is_live: 0 },
            { ...LIVE, is_live: 1, ended_at: sqlTs(NOW - 1_000) },
            { ...LIVE, is_live: 0, ended_at: sqlTs(NOW - 1_000) },
            { ...LIVE, state: 'ended' },
            { id: STREAM, user_id: 99, is_live: 1, visibility: 'public' },
            { id: STREAM, is_live: 1, visibility: 'public' },
            { ...LIVE, kind: 'agent' },
            { ...LIVE, curtain_up: 1 },
            { ...LIVE, channel: { id: 5, user_id: 99 } },
            { id: 0, user_id: CHANNEL, is_live: 1 },
        ];
        for (let i = 0; i < badBroadcasts.length; i++) {
            const h = harness({ broadcast: badBroadcasts[i] });
            assert.deepStrictEqual(await h.source.rows(CHANNEL), [], `bad broadcast #${i} returns []`);
            assert.strictEqual(h.readCalls.length, 0, `bad broadcast #${i} never reads Chat`);
            assert.strictEqual(h.source.size(), 0, `bad broadcast #${i} caches nothing`);
        }
        const missing = harness({ broadcast: async () => undefined });
        assert.deepStrictEqual(await missing.source.rows(CHANNEL), []);
        assert.strictEqual(missing.readCalls.length, 0, 'missing broadcast never reads Chat');
        const failing = harness({ broadcast: async () => { throw new Error('lookup down'); } });
        assert.deepStrictEqual(await failing.source.rows(CHANNEL), []);
        assert.strictEqual(failing.readCalls.length, 0, 'broadcast lookup failure never reads Chat');
    });

    await check('source: turning a cached broadcast private/offline drops the cache and returns []', async () => {
        const h = harness({ ttlMs: 1000 });
        assert.deepStrictEqual(await h.source.rows(CHANNEL), ['first line', 'second line', 'third line']);
        assert.strictEqual(h.source.size(), 1);
        h.setBroadcast({ ...LIVE, visibility: 'private' });
        assert.deepStrictEqual(await h.source.rows(CHANNEL), []);
        assert.strictEqual(h.source.size(), 0, 'non-public broadcast drops cached rows');
        const reads = h.readCalls.length;
        h.setBroadcast({ ...LIVE, is_live: 0 });
        assert.deepStrictEqual(await h.source.rows(CHANNEL), []);
        assert.strictEqual(h.readCalls.length, reads, 'offline broadcast reads nothing');
        h.setBroadcast(LIVE);
        assert.deepStrictEqual(await h.source.rows(CHANNEL), ['first line', 'second line', 'third line']);
        assert.strictEqual(h.readCalls.length, reads + 1, 'back-live broadcast reads again');
    });

    await check('source: stream-scoped Chat read query/context and callOptions.streamId verification', async () => {
        const h = harness();
        assert.deepStrictEqual(await h.source.rows(CHANNEL), ['first line', 'second line', 'third line']);
        assert.deepStrictEqual(h.readCalls[0].query, { stream_id: STREAM, limit: 500, types: ['chat'] });
        assert.deepStrictEqual(h.readCalls[0].context, { channelUserId: CHANNEL, streamId: STREAM, limit: 500 });
        assert.ok(!Object.prototype.hasOwnProperty.call(h.readCalls[0].query, 'channel_user_id'), 'never channel-wide history');
        h.source.invalidate(CHANNEL);
        assert.deepStrictEqual(await h.source.rows(CHANNEL, { streamId: STREAM }), ['first line', 'second line', 'third line']);
        const reads = h.readCalls.length;
        assert.deepStrictEqual(await h.source.rows(CHANNEL, { streamId: STREAM + 1 }), [], 'mismatched streamId returns []');
        assert.deepStrictEqual(await h.source.rows(CHANNEL, { streamId: 'abc' }), [], 'invalid streamId returns []');
        assert.strictEqual(h.readCalls.length, reads, 'streamId mismatch never reads Chat');
    });

    await check('source: other broadcast/channel rows in the response never count or leak', async () => {
        const two = threeRows().slice(0, 2);
        const otherStream = [
            row({ id: 200, stream_id: 999, user_id: 201, message: 'other broadcast 1', timestamp: sqlTs(NOW - 5000) }),
            row({ id: 201, stream_id: 999, user_id: 202, message: 'other broadcast 2', timestamp: sqlTs(NOW - 4000) }),
            row({ id: 202, stream_id: 999, user_id: 203, message: 'other broadcast 3', timestamp: sqlTs(NOW - 3000) }),
        ];
        const h = harness({ read: async () => [...two, ...otherStream] });
        assert.deepStrictEqual(await h.source.rows(CHANNEL), [], 'other broadcast lines do not supply eligible viewers');
        const h2 = harness({ read: async () => [...threeRows(), ...otherStream] });
        assert.deepStrictEqual(await h2.source.rows(CHANNEL), ['first line', 'second line', 'third line']);
    });

    await check('source: two versus three distinct eligible viewers and disallowed rows never leak', async () => {
        const two = threeRows().slice(0, 2);
        const noisy = [
            ...two,
            row({ id: 210, user_id: CHANNEL, message: 'owner text', timestamp: sqlTs(NOW - 2_500) }),
            row({ id: 211, user_id: 301, source_platform: 'ai', message: 'ai text', timestamp: sqlTs(NOW - 2_400) }),
            row({ id: 212, user_id: 302, message: 'donation text', message_type: 'donation', timestamp: sqlTs(NOW - 2_300) }),
            row({ id: 213, user_id: 303, hidden: true, message: 'hidden text', timestamp: sqlTs(NOW - 2_200) }),
            row({ id: 214, user_id: 304, opted_out: true, message: 'optout text', timestamp: sqlTs(NOW - 2_100) }),
            row({ id: 215, user_id: 305, stream_id: 999, message: 'other stream text', timestamp: sqlTs(NOW - 2_000) }),
        ];
        const h = harness({ read: async () => noisy });
        assert.deepStrictEqual(await h.source.rows(CHANNEL), [], 'two eligible viewers returns []');
        assert.strictEqual(h.readCalls.length, 1);
        const cachedEmpty = await h.source.rows(CHANNEL);
        assert.deepStrictEqual(cachedEmpty, []);
        assert.strictEqual(h.readCalls.length, 1, 'empty authorized result is cached within TTL');
        h.setRead(async () => [
            ...noisy,
            row({ id: 216, user_id: 103, message: 'eligible third', timestamp: sqlTs(NOW - 1_000) }),
        ]);
        h.source.invalidate(CHANNEL);
        const got = await h.source.rows(CHANNEL);
        assert.deepStrictEqual(got, ['first line', 'second line', 'eligible third']);
        for (const forbidden of ['owner text', 'ai text', 'donation text', 'hidden text', 'optout text', 'other stream text']) {
            assert.ok(!got.includes(forbidden), `excluded row not returned: ${forbidden}`);
        }
        assert.ok(got.every((line) => typeof line === 'string'));
        h.source.invalidate(CHANNEL);
        assert.deepStrictEqual(await h.source.rows(CHANNEL), ['first line', 'second line', 'eligible third']);
        assert.deepStrictEqual(await h.source.rows(CHANNEL), ['first line', 'second line', 'eligible third']);
    });

    await check('source: window is relative to each read now()', async () => {
        let clock = NOW;
        const fixed = threeRows(NOW);
        const h = harness({ read: async () => fixed, ttlMs: 100 });
        h.setClock(NOW);
        assert.deepStrictEqual(await h.source.rows(CHANNEL), ['first line', 'second line', 'third line']);
        h.source.invalidate(CHANNEL);
        h.setClock(NOW + WINDOW + 5_000);
        assert.deepStrictEqual(await h.source.rows(CHANNEL), [], 'same rows are outside the window at the next read now()');
        assert.strictEqual(h.readCalls.length, 2);
    });

    await check('source: async isOptedOut viewer check excludes viewers before the 3-viewer threshold', async () => {
        const seen = [];
        const h = harness({
            opts: {
                isOptedOut: async (viewerKey) => {
                    seen.push(viewerKey);
                    return viewerKey === 'u:103';
                },
            },
        });
        assert.deepStrictEqual(await h.source.rows(CHANNEL), []);
        assert.deepStrictEqual(seen.sort(), ['u:101', 'u:102', 'u:103']);
        h.source.invalidate(CHANNEL);
        h.source.clear();
        const h2 = harness({ opts: { isOptedOut: async () => false } });
        assert.deepStrictEqual(await h2.source.rows(CHANNEL), ['first line', 'second line', 'third line']);
    });

    await check('source: channel AI derivation opt-out denies reads and drops cache', async () => {
        const h = harness();
        assert.deepStrictEqual(await h.source.rows(CHANNEL), ['first line', 'second line', 'third line']);
        h.setDerivation(false);
        assert.deepStrictEqual(await h.source.rows(CHANNEL), []);
        assert.strictEqual(h.source.size(), 0, 'opt-out drops cached style rows');
        const reads = h.readCalls.length;
        assert.deepStrictEqual(await h.source.rows(CHANNEL), []);
        assert.strictEqual(h.readCalls.length, reads, 'opt-out never reads Chat');
        h.setDerivation(true);
        assert.deepStrictEqual(await h.source.rows(CHANNEL), ['first line', 'second line', 'third line']);
        assert.strictEqual(h.readCalls.length, reads + 1);
    });

    await check('source: broadcast change switches stream scope and never serves old stream cache', async () => {
        let broadcast = { id: 700, user_id: CHANNEL, is_live: 1 };
        const read = async (query, context, clock) => {
            const channelId = context.channelUserId;
            return threeRowsFor(channelId, query.stream_id, clock, [`stream ${query.stream_id} one`, `stream ${query.stream_id} two`, `stream ${query.stream_id} three`]);
        };
        const h = harness({ broadcast: async () => broadcast, read, ttlMs: 10_000 });
        assert.deepStrictEqual(await h.source.rows(CHANNEL), ['stream 700 one', 'stream 700 two', 'stream 700 three']);
        assert.strictEqual(h.source.size(), 1);
        broadcast = { id: 701, user_id: CHANNEL, is_live: 1 };
        assert.deepStrictEqual(await h.source.rows(CHANNEL), ['stream 701 one', 'stream 701 two', 'stream 701 three']);
        assert.strictEqual(h.readCalls.length, 2, 'new public broadcast is read, not old cache');
        assert.strictEqual(h.readCalls[1].query.stream_id, 701);
        assert.strictEqual(h.source.size(), 1, 'old broadcast entry dropped');
    });

    await check('source: default resolver/reader are lazy stream-scoped Chat client calls', async () => {
        const db = require('../server/db/database');
        const client = require('../server/chat/chat-client');
        const chatReads = require('../server/chat/chat-reads');
        const origGetStream = db.getStreamByUserId;
        const origDerivation = db.isAiDerivationEnabled;
        const origRead = client.readMessages;
        const origChannelMessages = chatReads.channelMessages;
        const defaultCalls = [];
        const resolverCalls = [];
        let derivation = true;
        let stream = { id: 900, user_id: 77, is_live: 1, ended_at: null };
        const messages = [
            ...threeRowsFor(77, 900, NOW, ['newest? one', 'two', 'three']).reverse(),
        ];
        let chatCalled = 0;
        db.getStreamByUserId = async (id) => { resolverCalls.push(id); return stream; };
        db.isAiDerivationEnabled = async (id) => { resolverCalls.push(`ai:${id}`); return derivation; };
        client.readMessages = async (query) => { defaultCalls.push(query); return { messages }; };
        chatReads.channelMessages = async () => { chatCalled++; throw new Error('channel-wide history must not be used'); };
        try {
            const source = createStyleSource({ now: () => NOW, ttlMs: 100 });
            assert.deepStrictEqual(await source.rows('77'), ['newest? one', 'two', 'three']);
            assert.deepStrictEqual(defaultCalls[0], { stream_id: 900, limit: 500, types: ['chat'] });
            assert.ok(resolverCalls.includes(77) && resolverCalls.includes('ai:77'));
            assert.strictEqual(chatCalled, 0, 'never channel-wide channelMessages');
            source.invalidate(77);
            await source.rows(77, { maxRows: 5 });
            assert.deepStrictEqual(defaultCalls[1], { stream_id: 900, limit: 40, types: ['chat'] });
            source.invalidate(77);
            await source.rows(77, { maxRows: 5000 });
            assert.deepStrictEqual(defaultCalls[2], { stream_id: 900, limit: 500, types: ['chat'] });
            source.invalidate(77);
            stream = null;
            const before = defaultCalls.length;
            assert.deepStrictEqual(await source.rows(77), [], 'no current stream returns []');
            assert.strictEqual(defaultCalls.length, before, 'no stream reads nothing');
            stream = { id: 900, user_id: 77, is_live: 1 };
            derivation = false;
            assert.deepStrictEqual(await source.rows(77), [], 'default derivation opt-out returns []');
            assert.strictEqual(defaultCalls.length, before, 'derivation opt-out reads nothing');
        } finally {
            db.getStreamByUserId = origGetStream;
            db.isAiDerivationEnabled = origDerivation;
            client.readMessages = origRead;
            chatReads.channelMessages = origChannelMessages;
        }
    });

    // ── createStyleSource: cache safety ──────────────────────────────────────
    await check('cache: fresh hit within TTL, expiry refresh with changed data, caller cannot mutate cache', async () => {
        let payload = ['first line', 'second line', 'third line'];
        const h = harness({ read: async () => threeRows(NOW, payload), ttlMs: 100 });
        const first = await h.source.rows(CHANNEL);
        assert.deepStrictEqual(first, payload);
        assert.strictEqual(h.readCalls.length, 1);
        assert.strictEqual(h.source.size(), 1);
        h.advance(99);
        const cached = await h.source.rows(CHANNEL);
        assert.deepStrictEqual(cached, payload);
        assert.strictEqual(h.readCalls.length, 1, 'within TTL served from cache');
        cached.push('mutated');
        assert.deepStrictEqual(await h.source.rows(CHANNEL), payload, 'cache is not caller-mutable');
        assert.strictEqual(h.readCalls.length, 1);
        payload = ['new one', 'new two', 'new three'];
        h.advance(1);
        const fresh = await h.source.rows(CHANNEL);
        assert.deepStrictEqual(fresh, payload, 'expiry triggers a fresh read');
        assert.strictEqual(h.readCalls.length, 2);
    });

    await check('cache: cold error/null/non-array/throw return [] and cache nothing', async () => {
        const failures = [
            async () => { throw new Error('chat down'); },
            async () => null,
            async () => undefined,
            async () => 'not an array',
            async () => 42,
            async () => ({ nope: [] }),
            async () => ({ messages: 'not an array' }),
        ];
        for (let i = 0; i < failures.length; i++) {
            const h = harness({ read: failures[i] });
            assert.deepStrictEqual(await h.source.rows(CHANNEL), [], `failure #${i} returns []`);
            assert.strictEqual(h.source.size(), 0, `failure #${i} caches nothing`);
            assert.strictEqual(h.readCalls.length, 1);
        }
    });

    await check('cache: error after good cache returns [] (never stale-while-error) and drops entry', async () => {
        const h = harness({ ttlMs: 50 });
        assert.deepStrictEqual(await h.source.rows(CHANNEL), ['first line', 'second line', 'third line']);
        assert.strictEqual(h.source.size(), 1);
        h.setRead(async () => { throw new Error('chat down'); });
        h.advance(50);
        assert.deepStrictEqual(await h.source.rows(CHANNEL), [], 'expired + throw returns [] not stale rows');
        assert.strictEqual(h.source.size(), 0, 'failed refresh drops the old entry');
        h.setRead(async () => null);
        h.advance(50);
        assert.deepStrictEqual(await h.source.rows(CHANNEL), [], 'null after outage returns []');
        assert.strictEqual(h.source.size(), 0);
        h.setRead(async () => ({ messages: { bad: true } }));
        h.advance(50);
        assert.deepStrictEqual(await h.source.rows(CHANNEL), [], 'non-array after outage returns []');
        assert.strictEqual(h.source.size(), 0);
        h.setRead(async () => threeRows(NOW, ['back one', 'back two', 'back three']));
        h.advance(50);
        assert.deepStrictEqual(await h.source.rows(CHANNEL), ['back one', 'back two', 'back three']);
        assert.strictEqual(h.source.size(), 1);
    });

    await check('cache: error while a fresh-but-too-small entry must refresh returns [] and drops it', async () => {
        const h = harness({ ttlMs: 1000, read: async () => threeRows(NOW, ['one', 'two', 'three']) });
        assert.deepStrictEqual(await h.source.rows(CHANNEL, { maxRows: 10 }), ['one', 'two', 'three']);
        assert.strictEqual(h.readCalls.length, 1);
        h.setRead(async () => { throw new Error('down'); });
        assert.deepStrictEqual(await h.source.rows(CHANNEL, { maxRows: 60 }), [], 'failed larger read does not return smaller stale rows');
        assert.strictEqual(h.source.size(), 0);
        h.setRead(async () => threeRows(NOW, ['fresh one', 'fresh two', 'fresh three']));
        assert.deepStrictEqual(await h.source.rows(CHANNEL, { maxRows: 60 }), ['fresh one', 'fresh two', 'fresh three']);
        assert.strictEqual(h.readCalls.length, 3);
    });

    await check('cache: empty successful read resets/stores [] and is cached until TTL', async () => {
        let result = threeRows(NOW, ['old one', 'old two', 'old three']);
        const h = harness({ read: async () => result, ttlMs: 100 });
        assert.deepStrictEqual(await h.source.rows(CHANNEL), ['old one', 'old two', 'old three']);
        result = [];
        h.advance(100);
        assert.deepStrictEqual(await h.source.rows(CHANNEL), [], 'empty success resets cache');
        assert.strictEqual(h.source.size(), 1);
        assert.deepStrictEqual(await h.source.rows(CHANNEL), []);
        assert.strictEqual(h.readCalls.length, 2, 'empty result is cached within TTL');
        result = threeRows(NOW, ['fresh one', 'fresh two', 'fresh three']);
        h.advance(100);
        assert.deepStrictEqual(await h.source.rows(CHANNEL), ['fresh one', 'fresh two', 'fresh three']);
        assert.strictEqual(h.readCalls.length, 3);
        const coldEmpty = harness({ read: async () => [] });
        assert.deepStrictEqual(await coldEmpty.source.rows(CHANNEL), []);
        assert.strictEqual(coldEmpty.source.size(), 1);
        assert.deepStrictEqual(await coldEmpty.source.rows(CHANNEL), []);
        assert.strictEqual(coldEmpty.readCalls.length, 1, 'cold empty success is cached');
    });

    await check('cache: in-flight invalidate discards late result, stores nothing, next call re-reads', async () => {
        const gate = deferred();
        let release = true;
        const h = harness({
            read: async () => {
                if (release) { release = false; return await gate.promise; }
                return threeRows(NOW, ['fresh one', 'fresh two', 'fresh three']);
            },
            ttlMs: 1000,
        });
        const pending = h.source.rows(CHANNEL);
        await waitFor(() => h.readCalls.length === 1, 'first read to start');
        h.source.invalidate(CHANNEL);
        assert.strictEqual(h.source.size(), 0);
        gate.resolve({ messages: threeRows(NOW, ['stale one', 'stale two', 'stale three']) });
        assert.deepStrictEqual(await pending, [], 'late result after invalidate is discarded');
        assert.strictEqual(h.source.size(), 0, 'late result is not cached');
        assert.deepStrictEqual(await h.source.rows(CHANNEL), ['fresh one', 'fresh two', 'fresh three']);
        assert.strictEqual(h.readCalls.length, 2, 'next call re-reads after invalidation');
    });

    await check('cache: invalidate immediately while rows() is pending returns [] and reads nothing later', async () => {
        const h = harness({ read: async () => threeRows(NOW) });
        const pending = h.source.rows(CHANNEL);
        h.source.invalidate(CHANNEL);
        assert.deepStrictEqual(await pending, []);
        assert.strictEqual(h.source.size(), 0);
    });

    await check('cache: clear during multiple in-flight reads discards all and stores nothing', async () => {
        const gates = new Map();
        let gated = true;
        const broadcasts = { 42: { id: 700, user_id: 42, is_live: 1 }, 43: { id: 701, user_id: 43, is_live: 1 } };
        const source = createStyleSource({
            ttlMs: 1000,
            now: () => NOW,
            resolveBroadcast: async (id) => broadcasts[id],
            isAiDerivationEnabled: async () => true,
            readMessages: async (query, context) => {
                if (!gated) return { messages: threeRowsFor(context.channelUserId, query.stream_id, NOW, ['a', 'b', 'c']) };
                const gate = deferred();
                gates.set(context.channelUserId, gate);
                return await gate.promise;
            },
        });
        const p42 = source.rows(42);
        const p43 = source.rows(43);
        await waitFor(() => gates.size === 2, 'both reads to start');
        source.clear();
        gated = false;
        assert.strictEqual(source.size(), 0);
        gates.get(42).resolve({ messages: threeRowsFor(42, 700, NOW, ['a', 'b', 'c']) });
        gates.get(43).resolve({ messages: threeRowsFor(43, 701, NOW, ['d', 'e', 'f']) });
        assert.deepStrictEqual(await p42, []);
        assert.deepStrictEqual(await p43, []);
        assert.strictEqual(source.size(), 0, 'clear discards all in-flight results');
        assert.deepStrictEqual(await source.rows(42), ['a', 'b', 'c']);
        assert.strictEqual(source.size(), 1);
    });

    await check('cache: older late read cannot overwrite newer result or return older data', async () => {
        const gates = [];
        const h = harness({
            read: async () => {
                const gate = deferred();
                gates.push(gate);
                return await gate.promise;
            },
            ttlMs: 1000,
        });
        const older = h.source.rows(CHANNEL);
        await waitFor(() => gates.length === 1, 'older read to start');
        const newer = h.source.rows(CHANNEL);
        await waitFor(() => gates.length === 2, 'newer read to start');
        gates[1].resolve({ messages: threeRows(NOW, ['new one', 'new two', 'new three']) });
        assert.deepStrictEqual(await newer, ['new one', 'new two', 'new three']);
        assert.strictEqual(h.source.size(), 1);
        gates[0].resolve({ messages: threeRows(NOW, ['old one', 'old two', 'old three']) });
        assert.deepStrictEqual(await older, [], 'late older read returns []');
        assert.strictEqual(h.source.size(), 1);
        assert.deepStrictEqual(await h.source.rows(CHANNEL), ['new one', 'new two', 'new three'], 'cache still holds newer result');
        assert.strictEqual(h.readCalls.length, 2);
    });

    await check('cache: older read finishing first while newer is pending is discarded and does not store', async () => {
        const gates = [];
        const h = harness({
            read: async () => {
                const gate = deferred();
                gates.push(gate);
                return await gate.promise;
            },
            ttlMs: 1000,
        });
        const older = h.source.rows(CHANNEL);
        await waitFor(() => gates.length === 1, 'older read to start');
        const newer = h.source.rows(CHANNEL);
        await waitFor(() => gates.length === 2, 'newer read to start');
        gates[0].resolve({ messages: threeRows(NOW, ['old one', 'old two', 'old three']) });
        assert.deepStrictEqual(await older, []);
        assert.strictEqual(h.source.size(), 0, 'older response does not populate cache while newer is pending');
        gates[1].resolve({ messages: threeRows(NOW, ['new one', 'new two', 'new three']) });
        assert.deepStrictEqual(await newer, ['new one', 'new two', 'new three']);
        assert.deepStrictEqual(await h.source.rows(CHANNEL), ['new one', 'new two', 'new three']);
    });

    await check('cache: timestamp is fetch start so a slow read expires on schedule, not at completion', async () => {
        const gate = deferred();
        const h = harness({
            read: async () => await gate.promise,
            ttlMs: 100,
        });
        const pending = h.source.rows(CHANNEL);
        await waitFor(() => h.readCalls.length === 1, 'slow read to start');
        h.advance(60);
        gate.resolve({ messages: threeRows(NOW, ['slow one', 'slow two', 'slow three']) });
        assert.deepStrictEqual(await pending, ['slow one', 'slow two', 'slow three']);
        h.setClock(NOW + 99);
        assert.deepStrictEqual(await h.source.rows(CHANNEL), ['slow one', 'slow two', 'slow three']);
        assert.strictEqual(h.readCalls.length, 1, 'still fresh 99ms after fetch start');
        h.setRead(async () => threeRows(NOW, ['newer one', 'newer two', 'newer three']));
        h.setClock(NOW + 100);
        assert.deepStrictEqual(await h.source.rows(CHANNEL), ['newer one', 'newer two', 'newer three']);
        assert.strictEqual(h.readCalls.length, 2, 'expired 100ms after fetch start, not 40ms after completion');
    });

    await check('cache: read completing at/after TTL is not stored as fresh and next call re-reads', async () => {
        const gate = deferred();
        const h = harness({ read: async () => await gate.promise, ttlMs: 100 });
        const pending = h.source.rows(CHANNEL);
        await waitFor(() => h.readCalls.length === 1, 'slow read to start');
        h.advance(100);
        gate.resolve({ messages: threeRows(NOW, ['late one', 'late two', 'late three']) });
        assert.deepStrictEqual(await pending, ['late one', 'late two', 'late three']);
        assert.strictEqual(h.source.size(), 0, 'already-expired result not cached');
        h.setRead(async () => threeRows(NOW, ['fresh one', 'fresh two', 'fresh three']));
        assert.deepStrictEqual(await h.source.rows(CHANNEL), ['fresh one', 'fresh two', 'fresh three']);
        assert.strictEqual(h.readCalls.length, 2);
    });

    await check('cache: maxChannels LRU stays bounded and drops the least recently used', async () => {
        const broadcasts = (id) => ({ id: 700 + id, user_id: id, is_live: 1 });
        const calls = [];
        const source = createStyleSource({
            maxChannels: 2,
            ttlMs: 10_000,
            now: () => NOW,
            resolveBroadcast: async (id) => broadcasts(id),
            isAiDerivationEnabled: async () => true,
            readMessages: async (query, context) => {
                calls.push(context.channelUserId);
                return { messages: threeRowsFor(context.channelUserId, query.stream_id, NOW, [`c${context.channelUserId} a`, `c${context.channelUserId} b`, `c${context.channelUserId} c`]) };
            },
        });
        assert.deepStrictEqual(await source.rows(1), ['c1 a', 'c1 b', 'c1 c']);
        assert.deepStrictEqual(await source.rows(2), ['c2 a', 'c2 b', 'c2 c']);
        assert.strictEqual(source.size(), 2);
        assert.deepStrictEqual(await source.rows(1), ['c1 a', 'c1 b', 'c1 c']);
        assert.deepStrictEqual(await source.rows(3), ['c3 a', 'c3 b', 'c3 c']);
        assert.strictEqual(source.size(), 2, 'cache stays bounded');
        assert.deepStrictEqual(calls, [1, 2, 3]);
        assert.deepStrictEqual(await source.rows(1), ['c1 a', 'c1 b', 'c1 c'], 'recently used channel 1 survived');
        assert.deepStrictEqual(calls, [1, 2, 3], 'channel 1 was a cache hit');
        assert.deepStrictEqual(await source.rows(2), ['c2 a', 'c2 b', 'c2 c'], 'evicted channel 2 re-reads');
        assert.deepStrictEqual(calls, [1, 2, 3, 2]);
        assert.strictEqual(source.size(), 2);
    });

    await check('cache: maxRows override trims cache, larger request re-reads, limits bound 40..500', async () => {
        const h = harness({ ttlMs: 10_000 });
        assert.deepStrictEqual(await h.source.rows(CHANNEL, { maxRows: 10 }), ['first line', 'second line', 'third line']);
        assert.strictEqual(h.readCalls[0].query.limit, 40, 'Chat limit floor is 40');
        assert.deepStrictEqual(await h.source.rows(CHANNEL, { maxRows: 1 }), ['third line'], 'smaller override slices cache');
        assert.strictEqual(h.readCalls.length, 1);
        assert.deepStrictEqual(await h.source.rows(CHANNEL, { maxRows: 60 }), ['first line', 'second line', 'third line']);
        assert.strictEqual(h.readCalls[1].query.limit, 60, 'larger override re-reads with its limit');
        h.source.invalidate(CHANNEL);
        await h.source.rows(CHANNEL, { maxRows: 1000 });
        assert.strictEqual(h.readCalls[2].query.limit, 500, 'Chat limit ceiling is 500');
    });

    await check('cache: invalidate/clear/size and botNames variant isolation still work', async () => {
        const botRows = [
            ...threeRows(),
            row({ id: 300, user_id: 104, username: 'BotOne', message: 'bot one says', timestamp: sqlTs(NOW - 900) }),
            row({ id: 301, user_id: 105, username: 'BotTwo', message: 'bot two says', timestamp: sqlTs(NOW - 800) }),
        ];
        const h = harness({ ttlMs: 10_000, read: async () => botRows });
        assert.deepStrictEqual(await h.source.rows(CHANNEL, { botNames: ['BotOne'] }),
            ['first line', 'second line', 'third line', 'bot two says']);
        assert.deepStrictEqual(await h.source.rows(CHANNEL), [
            'first line', 'second line', 'third line', 'bot one says', 'bot two says',
        ], 'base cache not filtered by earlier botNames call');
        assert.strictEqual(h.readCalls.length, 2);
        assert.deepStrictEqual(await h.source.rows(CHANNEL), [
            'first line', 'second line', 'third line', 'bot one says', 'bot two says',
        ]);
        assert.strictEqual(h.readCalls.length, 2, 'base cache reused');
        assert.deepStrictEqual(await h.source.rows(CHANNEL, { botNames: ['botone'] }),
            ['first line', 'second line', 'third line', 'bot two says']);
        assert.strictEqual(h.readCalls.length, 2, 'botNames cache key is canonical (case/order insensitive)');
        assert.deepStrictEqual(await h.source.rows(CHANNEL, { botNames: ['BOTTWO', 'BotOne'] }),
            ['first line', 'second line', 'third line']);
        assert.strictEqual(h.readCalls.length, 3);
        assert.deepStrictEqual(await h.source.rows(CHANNEL, { botNames: [] }), [
            'first line', 'second line', 'third line', 'bot one says', 'bot two says',
        ]);
        assert.strictEqual(h.readCalls.length, 3, 'empty botNames uses base cache');
        h.source.invalidate(CHANNEL);
        assert.strictEqual(h.source.size(), 0, 'invalidate clears every botNames variant for the channel');

        const multi = harness({
            broadcast: async (id) => ({ id: 700 + id, user_id: id, is_live: 1 }),
            read: async (query, context) => ({ messages: threeRowsFor(context.channelUserId, query.stream_id, NOW, [`u${context.channelUserId} 1`, `u${context.channelUserId} 2`, `u${context.channelUserId} 3`]) }),
        });
        await multi.source.rows(42);
        await multi.source.rows(43);
        assert.strictEqual(multi.source.size(), 2);
        multi.source.invalidate(42);
        assert.strictEqual(multi.source.size(), 1);
        const before = multi.readCalls.length;
        await multi.source.rows(42);
        assert.strictEqual(multi.readCalls.length, before + 1, 'invalidated channel is read again');
        multi.source.invalidate(0);
        multi.source.invalidate('nope');
        multi.source.invalidate(9999);
        assert.strictEqual(multi.source.size(), 2, 'invalidate missing/invalid ids is a no-op on cache size');
        multi.source.clear();
        assert.strictEqual(multi.source.size(), 0);
        const afterClear = multi.readCalls.length;
        await multi.source.rows(43);
        assert.strictEqual(multi.readCalls.length, afterClear + 1, 'cleared channel is read again');
    });

    await check('source: invalid channel ids return [] without touching broadcast or Chat', async () => {
        const h = harness();
        for (const id of [undefined, null, 0, -5, '', 'abc', 1.5, true]) {
            assert.deepStrictEqual(await h.source.rows(id), []);
        }
        assert.strictEqual(h.broadcastCalls.length, 0);
        assert.strictEqual(h.readCalls.length, 0);
        assert.strictEqual(h.source.size(), 0);
    });

    await check('cache: disallowed raw row text never appears in cached output after a hit', async () => {
        const raw = [
            ...threeRows(NOW, ['keep one', 'keep two', 'keep three']),
            row({ id: 400, user_id: 101, message: 'keep one again', timestamp: sqlTs(NOW - 500) }),
            row({ id: 401, user_id: CHANNEL, message: 'OWNER SECRET', timestamp: sqlTs(NOW - 400) }),
            row({ id: 402, user_id: 301, source_platform: 'ai', message: 'AI SECRET', timestamp: sqlTs(NOW - 300) }),
            row({ id: 403, user_id: 302, message: 'DONATION SECRET', message_type: 'donation', timestamp: sqlTs(NOW - 200) }),
            row({ id: 404, user_id: 303, hidden: true, message: 'HIDDEN SECRET', timestamp: sqlTs(NOW - 100) }),
            row({ id: 405, user_id: 304, opted_out: true, message: 'OPTOUT SECRET', timestamp: sqlTs(NOW - 50) }),
        ];
        const h = harness({ read: async () => raw, ttlMs: 1000 });
        const first = await h.source.rows(CHANNEL);
        assert.deepStrictEqual(first, ['keep one', 'keep two', 'keep three', 'keep one again']);
        const second = await h.source.rows(CHANNEL);
        assert.deepStrictEqual(second, first);
        assert.strictEqual(h.readCalls.length, 1, 'second read came from normalized cache');
        assert.ok(second.every((line) => typeof line === 'string' && !/SECRET|OWNER|AI |DONATION|HIDDEN|OPTOUT/.test(line)));
    });

    if (failures.length) {
        for (const failure of failures) console.error(`FAIL ${failure.name}: ${failure.message}`);
        console.error(`ai viewers style source: ${failures.length} check(s) failed`);
        process.exit(1);
    }
    console.log('ai viewers style source: all checks passed');
}

main().catch((err) => { console.error(err); process.exit(1); });
