'use strict';
/**
 * Bounded real-chat style source for AI viewers (plan-ai-viewers-1219, "Style from the real channel").
 * Owner, 12-19: "the entire AI viewer system needs to be completely recoded and made more realistic
 * and not less spammy and more reactiony, and also like use all the AI features and analysis and
 * transcriptions and all the other data together."
 *
 * Covers the four review findings on PR #1657:
 * 1. Real Chat reader eligibility fields + strict fail-closed three-eligible-viewer threshold
 *    (metadata/flags/source, filtered/expired/deleted/opted-out/bot/moderated rows never count;
 *    missing/malformed eligibility fields never count; fresh Chat rows refreshed every call).
 * 2. No verbatim cache (cache holds only authorized aggregate counts), completion-time 60s window
 *    (late reads return []), deletion/expiry/opt-out honored on cached calls, threshold-safe trimming
 *    (backfill/remove newest rows while keeping >=3 distinct viewers; maxRows below 3 => []).
 * 3. Strict fail-closed consent helper + style-source default, revalidation after every await
 *    (stream switch, private/unlisted/offline/ended, consent revocation during read/revalidation/
 *    opt-out), concurrent generation safety.
 * 4. Per-channel cancellation (unrelated invalidate does not cancel valid reads; target invalidate
 *    cancels; clear cancels all), bounded tracking maps with LRU eviction synced to cache.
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
        anon_id: null,
        username: 'alice',
        message: 'hello there',
        message_type: 'chat',
        source_platform: null,
        is_deleted: 0,
        is_filtered: 0,
        auto_delete_at: null,
        metadata: null,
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
        anon_id: null,
        username: `viewer${i + 1}`,
        message,
        message_type: 'chat',
        source_platform: null,
        is_deleted: 0,
        is_filtered: 0,
        auto_delete_at: null,
        metadata: null,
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
        const noChannel = row({ id: 42, user_id: 203, message: 'missing channel' });
        delete noChannel.channel_user_id;
        const noStream = row({ id: 43, user_id: 204, message: 'missing stream' });
        delete noStream.stream_id;
        assert.deepStrictEqual(norm([...two, otherStream, otherChannel, noChannel, noStream]), [],
            'other/missing broadcasts/channels never count');
        const mixed = [...threeRows(), ...badTypes.slice(0, 3), otherStream, otherChannel, noChannel, noStream];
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

    await check('normalize: strict Chat eligibility fields fail closed (missing/malformed never count)', () => {
        const two = threeRows().slice(0, 2);
        const missingFields = ['is_deleted', 'is_filtered', 'auto_delete_at', 'metadata', 'source_platform', 'stream_id', 'channel_user_id'];
        for (const field of missingFields) {
            const missing = row({ id: 200 + missingFields.indexOf(field), user_id: 1000 + missingFields.indexOf(field), message: `missing ${field}` });
            delete missing[field];
            assert.deepStrictEqual(norm([...two, missing]), [], `missing ${field} fails closed`);
        }
        const malformed = [
            row({ id: 210, user_id: 1101, metadata: 'not json', message: 'meta malformed' }),
            row({ id: 211, user_id: 1102, metadata: '[]', message: 'meta array string' }),
            row({ id: 212, user_id: 1103, metadata: [], message: 'meta array' }),
            row({ id: 213, user_id: 1104, metadata: 42, message: 'meta number' }),
            row({ id: 214, user_id: 1105, metadata: '', message: 'meta blank' }),
            row({ id: 215, user_id: 1106, is_deleted: 'unknown', message: 'deleted shape' }),
            row({ id: 216, user_id: 1107, is_filtered: null, message: 'filtered null' }),
            row({ id: 217, user_id: 1108, auto_delete_at: '', message: 'expiry blank' }),
            row({ id: 218, user_id: 1109, auto_delete_at: 'not-a-time', message: 'expiry malformed' }),
            row({ id: 219, user_id: 1110, source_platform: 7, message: 'platform shape' }),
        ];
        assert.deepStrictEqual(norm([...two, ...malformed]), [], 'malformed eligibility fields never count toward 3');
        const chatShaped = [
            row({ id: 230, user_id: 1201, username: 'Vibe', source_platform: 'ai', metadata: '{"bot":1,"source":"vibe-voice"}', message: 'bot marker' }),
            row({ id: 231, user_id: 1202, metadata: '{"moderated":true}', message: 'moderated metadata' }),
            row({ id: 232, user_id: 1203, metadata: '{"filtered":true}', message: 'filtered metadata' }),
            row({ id: 233, user_id: 1204, metadata: '{"hidden":true}', message: 'hidden metadata' }),
            row({ id: 234, user_id: 1205, metadata: '{"opted_out":true}', message: 'opted out metadata' }),
            row({ id: 235, user_id: 1206, metadata: '{"do_not_train":true}', message: 'do not train metadata' }),
            row({ id: 236, user_id: 1207, metadata: '{"expires_at":"2020-01-01T00:00:00.000Z"}', message: 'expired metadata' }),
            row({ id: 237, user_id: 1208, is_filtered: 1, message: 'filtered column' }),
            row({ id: 238, user_id: 1209, is_deleted: 1, message: 'deleted column' }),
            row({ id: 239, user_id: 1210, source_platform: 'ai', message: 'ai platform' }),
        ];
        assert.deepStrictEqual(norm([...two, ...chatShaped]), [], 'real Chat bot/moderation/opt-out/expiry rows never count');
        const futureExpiry = row({
            id: 240, user_id: 1211, username: 'viewer201', message: 'future expiry ok',
            auto_delete_at: isoTs(NOW + 30_000), metadata: '{"vip_badge":null}',
            timestamp: sqlTs(NOW - 500),
        });
        const allowed = norm([...threeRows(), ...chatShaped, futureExpiry]);
        assert.deepStrictEqual(allowed, ['first line', 'second line', 'third line', 'future expiry ok']);
        assert.ok(allowed.every((line) => !/marker|metadata|column|platform|opt|moderated|filtered|hidden/.test(line)));
    });

    await check('normalize: trimming keeps >=3 distinct viewers and maxRows < 3 returns []', () => {
        const heavy = [
            row({ id: 1, user_id: 101, message: 'b1', timestamp: sqlTs(NOW - 10_000) }),
            row({ id: 2, user_id: 102, message: 'c1', timestamp: sqlTs(NOW - 9_000) }),
        ];
        for (let i = 0; i < 10; i++) {
            heavy.push(row({ id: 10 + i, user_id: 103, message: `a${i + 1}`, timestamp: sqlTs(NOW - 8_000 + i * 500) }));
        }
        assert.deepStrictEqual(norm(heavy, { maxRows: 4 }), ['b1', 'c1', 'a9', 'a10'],
            'newest slice of 4 is all viewer 103; backfill keeps 3 viewers within maxRows');
        assert.deepStrictEqual(norm(heavy, { maxRows: 3 }), ['b1', 'c1', 'a10'], 'maxRows 3 keeps one row per viewer');
        assert.deepStrictEqual(norm(heavy, { maxRows: 2 }), [], 'maxRows below minViewers returns []');
        assert.deepStrictEqual(norm(heavy, { maxRows: 1 }), [], 'maxRows 1 returns []');
        assert.deepStrictEqual(norm(heavy, { maxRows: 5 }), ['b1', 'c1', 'a8', 'a9', 'a10']);
        const twoViewersHeavy = heavy.filter((r) => r.user_id !== 102);
        assert.deepStrictEqual(norm(twoViewersHeavy, { maxRows: 4 }), [], 'heavy single viewer + one other still needs 3');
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
        assert.strictEqual(h.source.size(), 0, 'non-public broadcast drops cached summary');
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
        assert.deepStrictEqual(await h.source.rows(CHANNEL), []);
        assert.strictEqual(h.readCalls.length, 2, 'rows always reads Chat fresh (no verbatim cache)');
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
        assert.strictEqual(h.source.size(), 0, 'opt-out drops cached summary');
        const reads = h.readCalls.length;
        assert.deepStrictEqual(await h.source.rows(CHANNEL), []);
        assert.strictEqual(h.readCalls.length, reads, 'opt-out never reads Chat');
        h.setDerivation(true);
        assert.deepStrictEqual(await h.source.rows(CHANNEL), ['first line', 'second line', 'third line']);
        assert.strictEqual(h.readCalls.length, reads + 1);
    });

    await check('source: broadcast change switches stream scope and never serves old stream cache', async () => {
        let broadcast = { id: 700, user_id: CHANNEL, is_live: 1 };
        const read = async (query, context2, clock) => {
            const channelId = context2.channelUserId;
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
        const origGetStream = db.getCurrentPublishedStyleBroadcast;
        const origStrict = db.isAiDerivationEnabledStrict;
        const origRead = client.readViewerStyleMessages;
        const origChannelMessages = chatReads.channelMessages;
        const defaultCalls = [];
        const resolverCalls = [];
        let derivation = true;
        let stream = { id: 900, user_id: 77, is_live: 1, ended_at: null };
        let messages = [
            ...threeRowsFor(77, 900, NOW, ['newest? one', 'two', 'three']).reverse(),
        ];
        let chatCalled = 0;
        db.getCurrentPublishedStyleBroadcast = async (id) => { resolverCalls.push(id); return stream; };
        db.isAiDerivationEnabledStrict = async (id) => { resolverCalls.push(`ai:${id}`); return derivation; };
        client.readViewerStyleMessages = async (query) => { defaultCalls.push(query); return { messages }; };
        chatReads.channelMessages = async () => { chatCalled++; throw new Error('channel-wide history must not be used'); };
        try {
            const source = createStyleSource({ now: () => NOW, ttlMs: 100 });
            assert.deepStrictEqual(await source.rows('77'), ['newest? one', 'two', 'three']);
            assert.deepStrictEqual(defaultCalls.slice(0, 2), Array(2).fill({ stream_id: 900, channel_user_id: 77, limit: 500 }));
            assert.ok(resolverCalls.includes(77) && resolverCalls.includes('ai:77'));
            assert.strictEqual(chatCalled, 0, 'never channel-wide channelMessages');
            source.invalidate(77);
            await source.rows(77, { maxRows: 5 });
            assert.deepStrictEqual(defaultCalls.slice(2, 4), Array(2).fill({ stream_id: 900, channel_user_id: 77, limit: 40 }));
            source.invalidate(77);
            await source.rows(77, { maxRows: 5000 });
            assert.deepStrictEqual(defaultCalls.slice(4, 6), Array(2).fill({ stream_id: 900, channel_user_id: 77, limit: 500 }));
            source.invalidate(77);
            stream = null;
            const before = defaultCalls.length;
            assert.deepStrictEqual(await source.rows(77), [], 'no current stream returns []');
            assert.strictEqual(defaultCalls.length, before, 'no stream reads nothing');
            stream = { id: 900, user_id: 77, is_live: 1 };
            derivation = false;
            assert.deepStrictEqual(await source.rows(77), [], 'default derivation opt-out returns []');
            assert.strictEqual(defaultCalls.length, before, 'derivation opt-out reads nothing');
            derivation = true;
            // Real Chat-shaped rows with bot/moderation/opt-out/expiry metadata never count.
            const noisy = [
                ...threeRowsFor(77, 900, NOW, ['ok one', 'ok two', 'ok three']),
                row({ id: 950, stream_id: 900, channel_user_id: 77, user_id: 101, username: 'Vibe', source_platform: 'ai', metadata: '{"bot":1,"source":"vibe-voice"}', message: 'bot secret', timestamp: sqlTs(NOW - 900) }),
                row({ id: 951, stream_id: 900, channel_user_id: 77, user_id: 102, is_filtered: 1, message: 'filtered secret', timestamp: sqlTs(NOW - 800) }),
                row({ id: 952, stream_id: 900, channel_user_id: 77, user_id: 103, auto_delete_at: sqlTs(NOW - 100), message: 'expired secret', timestamp: sqlTs(NOW - 700) }),
                row({ id: 953, stream_id: 900, channel_user_id: 77, user_id: 104, metadata: '{"opted_out":true}', message: 'optout secret', timestamp: sqlTs(NOW - 600) }),
            ];
            messages = noisy;
            source.invalidate(77);
            assert.deepStrictEqual(await source.rows(77), ['ok one', 'ok two', 'ok three']);
            // Old Chat response lacking the required eligibility fields fails closed.
            messages = threeRowsFor(77, 900, NOW, ['legacy one', 'legacy two', 'legacy three']).map((r) => {
                const { metadata, is_deleted, is_filtered, auto_delete_at, ...legacy } = r;
                void metadata; void is_deleted; void is_filtered; void auto_delete_at;
                return legacy;
            });
            source.invalidate(77);
            assert.deepStrictEqual(await source.rows(77), [], 'rows missing eligibility fields never count');
            assert.strictEqual(source.size(), 1, 'empty summary stored, not text');
        } finally {
            db.getCurrentPublishedStyleBroadcast = origGetStream;
            db.isAiDerivationEnabledStrict = origStrict;
            client.readViewerStyleMessages = origRead;
            chatReads.channelMessages = origChannelMessages;
        }
    });

    // ── finding 3: fail-closed consent + delayed revalidation ─────────────────
    await check('consent: strict DB helper fails closed for bad ids/errors/missing/wrong-shape rows', async () => {
        const db = require('../server/db/database');
        assert.strictEqual(typeof db.isAiDerivationEnabledStrict, 'function');
        for (const badId of [undefined, null, '', 0, -1, 1.5, 'abc', true]) {
            assert.strictEqual(await db.isAiDerivationEnabledStrict(badId), false, `invalid id ${String(badId)} denied`);
        }
        const withRow = async (row) => {
            let calls = 0;
            const value = await db.isAiDerivationEnabledStrict(42, async (sql, params) => {
                calls++;
                assert.ok(/FROM channels WHERE user_id = \?/.test(sql));
                assert.deepStrictEqual(params, [42]);
                if (row instanceof Error) throw row;
                return row;
            });
            assert.strictEqual(calls, 1);
            return value;
        };
        assert.strictEqual(await withRow(new Error('db down')), false, 'DB error denies');
        const denied = [null, undefined, {}, { ai_derivation_enabled: null }, { ai_derivation_enabled: undefined },
            { ai_derivation_enabled: 0 }, { ai_derivation_enabled: '0' }, { ai_derivation_enabled: false },
            { ai_derivation_enabled: 'true' }, { ai_derivation_enabled: 2 }, []];
        for (const rowValue of denied) {
            assert.strictEqual(await withRow(rowValue), false, `missing/wrong shape denies: ${JSON.stringify(rowValue)}`);
        }
        for (const allowed of [1, '1', true]) {
            assert.strictEqual(await withRow({ ai_derivation_enabled: allowed }), true);
        }
        for (const bad of [
            async () => { throw new Error('lookup failed'); },
            async () => false, async () => 1, async () => 'true', async () => null,
        ]) {
            const h = harness({ opts: { isAiDerivationEnabled: bad } });
            assert.deepStrictEqual(await h.source.rows(CHANNEL), []);
            assert.strictEqual(h.readCalls.length, 0, 'non-true/erroring consent never reads Chat');
        }
    });

    await check('source: default consent helper fails closed (strict helper error/false/unknown shape)', async () => {
        const db = require('../server/db/database');
        const client = require('../server/chat/chat-client');
        const origGetStream = db.getCurrentPublishedStyleBroadcast;
        const origStrict = db.isAiDerivationEnabledStrict;
        const origRead = client.readViewerStyleMessages;
        let reads = 0;
        db.getCurrentPublishedStyleBroadcast = async () => LIVE;
        client.readViewerStyleMessages = async () => { reads++; return { messages: threeRows(NOW) }; };
        try {
            for (const impl of [
                async () => { throw new Error('db down'); },
                async () => false, async () => 1, async () => 'true', async () => null,
            ]) {
                db.isAiDerivationEnabledStrict = impl;
                const source = createStyleSource({ now: () => NOW, ttlMs: 100 });
                assert.deepStrictEqual(await source.rows(CHANNEL), []);
                assert.strictEqual(reads, 0, 'denied consent reads no Chat rows');
            }
            db.isAiDerivationEnabledStrict = undefined;
            const missing = createStyleSource({ now: () => NOW, ttlMs: 100 });
            assert.deepStrictEqual(await missing.rows(CHANNEL), []);
            assert.strictEqual(reads, 0, 'missing strict helper fails closed');
            db.isAiDerivationEnabledStrict = async () => true;
            const ok = createStyleSource({ now: () => NOW, ttlMs: 100 });
            assert.deepStrictEqual(await ok.rows(CHANNEL), ['first line', 'second line', 'third line']);
            assert.strictEqual(reads, 2);
        } finally {
            db.getCurrentPublishedStyleBroadcast = origGetStream;
            db.isAiDerivationEnabledStrict = origStrict;
            client.readViewerStyleMessages = origRead;
        }
    });

    await check('source: delayed in-flight read discarded after stream switch', async () => {
        const gate = deferred();
        let broadcast = { ...LIVE };
        let first = true;
        const h = harness({
            broadcast: async () => broadcast,
            read: async (query, context2, clock) => {
                if (first) { first = false; return await gate.promise; }
                return threeRowsFor(context2.channelUserId, query.stream_id, clock, ['new stream one', 'new stream two', 'new stream three']);
            },
            ttlMs: 10_000,
        });
        const pending = h.source.rows(CHANNEL);
        await waitFor(() => h.readCalls.length === 1, 'old stream read to start');
        broadcast = { id: STREAM + 1, user_id: CHANNEL, is_live: 1, visibility: 'public' };
        gate.resolve({ messages: threeRows(NOW, ['old stream one', 'old stream two', 'old stream three']) });
        assert.deepStrictEqual(await pending, [], 'late result for old stream is discarded');
        assert.strictEqual(h.source.size(), 0, 'old stream result is never cached');
        assert.ok(!JSON.stringify(h.source.debugState()).includes('old stream'), 'no old text in summary state');
        assert.deepStrictEqual(await h.source.rows(CHANNEL), ['new stream one', 'new stream two', 'new stream three']);
        assert.strictEqual(h.readCalls[1].query.stream_id, STREAM + 1, 'next read follows the new public broadcast');
        assert.strictEqual(h.source.size(), 1);
    });

    await check('source: concurrent stream switch keeps the newer read result and old read returns []', async () => {
        const oldGate = deferred();
        let broadcast = { ...LIVE };
        let firstOld = true;
        const h = harness({
            broadcast: async () => broadcast,
            read: async (query, context2, clock) => {
                if (firstOld && query.stream_id === STREAM) { firstOld = false; return await oldGate.promise; }
                return threeRowsFor(context2.channelUserId, query.stream_id, clock, ['newer one', 'newer two', 'newer three']);
            },
            ttlMs: 10_000,
        });
        const oldRead = h.source.rows(CHANNEL);
        await waitFor(() => h.readCalls.length === 1, 'old stream read pending');
        broadcast = { id: STREAM + 1, user_id: CHANNEL, is_live: 1, visibility: 'public' };
        const newRead = h.source.rows(CHANNEL);
        assert.deepStrictEqual(await newRead, ['newer one', 'newer two', 'newer three']);
        assert.strictEqual(h.source.size(), 1);
        const before = h.source.debugState().cache[0].summary.chars;
        oldGate.resolve({ messages: threeRows(NOW, ['old one', 'old two', 'old three']) });
        assert.deepStrictEqual(await oldRead, [], 'old-stream read discarded after newer read completed');
        assert.strictEqual(h.source.size(), 1);
        assert.strictEqual(h.source.debugState().cache[0].summary.chars, before, 'newer summary survives old read');
        assert.ok(!JSON.stringify(h.source.debugState()).includes('old one'));
        assert.strictEqual(h.source.debugState().cache[0].streamId, STREAM + 1);
    });

    await check('source: delayed in-flight read discarded after going private/unlisted/offline/ended', async () => {
        const changedBroadcasts = [
            { ...LIVE, visibility: 'private' },
            { ...LIVE, visibility: 'unlisted' },
            { ...LIVE, is_live: 1, ended_at: sqlTs(NOW) },
            { ...LIVE, is_live: 0 },
            { ...LIVE, state: 'ended' },
        ];
        for (let i = 0; i < changedBroadcasts.length; i++) {
            const gate = deferred();
            const h = harness({ read: async () => await gate.promise, ttlMs: 10_000 });
            const pending = h.source.rows(CHANNEL);
            await waitFor(() => h.readCalls.length === 1, `read ${i} to start`);
            h.setBroadcast(changedBroadcasts[i]);
            gate.resolve({ messages: threeRows(NOW, [`stale ${i} one`, `stale ${i} two`, `stale ${i} three`]) });
            assert.deepStrictEqual(await pending, [], `privacy change #${i} discards delayed result`);
            assert.strictEqual(h.source.size(), 0, `privacy change #${i} caches nothing`);
            assert.ok(!JSON.stringify(h.source.debugState()).includes(`stale ${i}`), `privacy change #${i} leaves no text in state`);
            const reads = h.readCalls.length;
            assert.deepStrictEqual(await h.source.rows(CHANNEL), [], `privacy change #${i} next call returns []`);
            assert.strictEqual(h.readCalls.length, reads, `privacy change #${i} next call reads nothing`);
        }
    });

    await check('source: delayed in-flight read discarded after consent revocation', async () => {
        for (const revoke of [false, 'throw', 'truthy']) {
            const gate = deferred();
            let readStarted = false;
            if (revoke === 'throw') {
                let throwing = false;
                const source = createStyleSource({
                    ttlMs: 10_000,
                    now: () => NOW,
                    resolveBroadcast: async () => LIVE,
                    isAiDerivationEnabled: async () => {
                        if (throwing) throw new Error('consent lookup down');
                        return true;
                    },
                    readMessages: async () => {
                        readStarted = true;
                        return await gate.promise;
                    },
                });
                const pendingThrow = source.rows(CHANNEL);
                await waitFor(() => readStarted, 'throw revocation read pending');
                throwing = true;
                gate.resolve({ messages: threeRows(NOW, ['revoked one', 'revoked two', 'revoked three']) });
                assert.deepStrictEqual(await pendingThrow, [], 'throwing consent during read discards result');
                assert.strictEqual(source.size(), 0);
                assert.ok(!JSON.stringify(source.debugState()).includes('revoked one'));
                continue;
            }
            const h = harness({ read: async () => { readStarted = true; return await gate.promise; }, ttlMs: 10_000 });
            const pending = h.source.rows(CHANNEL);
            await waitFor(() => readStarted, `revocation ${revoke} read to start`);
            await waitFor(() => h.readCalls.length === 1, `revocation ${revoke} read recorded`);
            if (revoke === 'truthy') h.setDerivation(1);
            else h.setDerivation(false);
            gate.resolve({ messages: threeRows(NOW, ['revoked one', 'revoked two', 'revoked three']) });
            assert.deepStrictEqual(await pending, [], `revoked consent (${String(revoke)}) discards delayed result`);
            assert.strictEqual(h.source.size(), 0, 'revoked consent caches nothing');
            assert.ok(!JSON.stringify(h.source.debugState()).includes('revoked one'));
            const reads = h.readCalls.length;
            assert.deepStrictEqual(await h.source.rows(CHANNEL), [], 'revoked opt-out next call []');
            assert.strictEqual(h.readCalls.length, reads, 'revoked opt-out reads nothing');
        }
    });

    await check('source: consent revoked while revalidation broadcast lookup is pending is caught', async () => {
        let broadcastCalls = 0;
        const gateBroadcast = deferred();
        let derivation = true;
        let consentCalls = 0;
        const source = createStyleSource({
            ttlMs: 1000,
            now: () => NOW,
            resolveBroadcast: async () => {
                broadcastCalls++;
                if (broadcastCalls === 3) return await gateBroadcast.promise;
                return LIVE;
            },
            isAiDerivationEnabled: async () => { consentCalls++; return derivation; },
            readMessages: async () => ({ messages: threeRows(NOW, ['race one', 'race two', 'race three']) }),
        });
        const pending = source.rows(CHANNEL);
        await waitFor(() => broadcastCalls === 3, 'revalidation broadcast lookup to start');
        derivation = false;
        gateBroadcast.resolve(LIVE);
        assert.deepStrictEqual(await pending, [], 'consent revoked during broadcast revalidation discards result');
        assert.strictEqual(source.size(), 0);
        assert.ok(consentCalls >= 4, 'consent re-checked after broadcast revalidation');
    });

    await check('source: consent/privacy change while opt-out check is pending discards result', async () => {
        const optGate = deferred();
        let optStarted = false;
        let broadcast = { ...LIVE };
        const source = createStyleSource({
            ttlMs: 1000,
            now: () => NOW,
            resolveBroadcast: async () => broadcast,
            isAiDerivationEnabled: async () => true,
            isOptedOut: async () => { optStarted = true; return await optGate.promise; },
            readMessages: async () => ({ messages: threeRows(NOW, ['opt one', 'opt two', 'opt three']) }),
        });
        const pending = source.rows(CHANNEL);
        await waitFor(() => optStarted, 'opt-out read pending');
        broadcast = { ...LIVE, visibility: 'private' };
        optGate.resolve(false);
        assert.deepStrictEqual(await pending, [], 'privacy change during opt-out await discards result');
        assert.strictEqual(source.size(), 0);
        assert.ok(!JSON.stringify(source.debugState()).includes('opt one'));

        const optGate2 = deferred();
        let optStarted2 = false;
        let consent = true;
        const source2 = createStyleSource({
            ttlMs: 1000,
            now: () => NOW,
            resolveBroadcast: async () => LIVE,
            isAiDerivationEnabled: async () => consent,
            isOptedOut: async () => { optStarted2 = true; return await optGate2.promise; },
            readMessages: async () => ({ messages: threeRows(NOW, ['opt one', 'opt two', 'opt three']) }),
        });
        const pending2 = source2.rows(CHANNEL);
        await waitFor(() => optStarted2, 'opt-out read2 pending');
        consent = false;
        optGate2.resolve(false);
        assert.deepStrictEqual(await pending2, [], 'consent revocation during opt-out await discards result');
        assert.strictEqual(source2.size(), 0);
        assert.ok(!JSON.stringify(source2.debugState()).includes('opt one'));
    });

    // ── createStyleSource: cache safety (aggregates only, fresh reads) ───────
    await check('cache: rows always read fresh; cache holds only authorized non-verbatim aggregate summary', async () => {
        let payload = ['first line', 'second line', 'third line'];
        const h = harness({ read: async () => threeRows(NOW, payload), ttlMs: 1000 });
        const first = await h.source.rows(CHANNEL);
        assert.deepStrictEqual(first, payload);
        assert.strictEqual(h.readCalls.length, 1);
        assert.strictEqual(h.source.size(), 1);
        const state = h.source.debugState();
        assert.deepStrictEqual(state.cache[0].summary, { count: 3, chars: 31, questions: 0, emotes: 0, longest: 11 });
        assert.ok(!JSON.stringify(state).includes('first line'), 'summary never contains chat text');
        assert.ok(!JSON.stringify(state).includes('alice') && !JSON.stringify(state).includes('101'), 'summary never contains usernames/ids');
        const second = await h.source.rows(CHANNEL);
        assert.deepStrictEqual(second, payload);
        assert.strictEqual(h.readCalls.length, 2, 'within TTL still reads Chat fresh (no cached text served)');
        second.push('mutated');
        payload = ['new one', 'new two', 'new three'];
        assert.deepStrictEqual(await h.source.rows(CHANNEL), payload, 'fresh read wins over cached summary');
        assert.strictEqual(h.readCalls.length, 3);
        assert.strictEqual(h.source.debugState().cache[0].summary.count, 3);
        assert.strictEqual(h.source.debugState().cache[0].summary.chars, 23);
    });

    await check('cache: cached call after 60s window, deletion or opt-out never returns removed/expired text', async () => {
        // 60-second window: same rows, clock past window => [] with no cached text.
        const fixed = threeRows(NOW, ['window secret one', 'window secret two', 'window secret three']);
        const h = harness({ read: async () => fixed, ttlMs: 10 * 60_000 });
        assert.deepStrictEqual(await h.source.rows(CHANNEL), ['window secret one', 'window secret two', 'window secret three']);
        h.advance(WINDOW + 1);
        assert.deepStrictEqual(await h.source.rows(CHANNEL), [], 'late/cached call after 60s never returns expired text');
        assert.strictEqual(h.source.debugState().cache[0].summary.count, 0);
        assert.ok(!JSON.stringify(h.source.debugState()).includes('window secret'));

        // Deletion: next fresh read omits deleted row; old text never served past deletion.
        let rows = threeRows(NOW, ['keep one', 'deleted secret', 'keep three']);
        const h2 = harness({ read: async () => rows, ttlMs: 10 * 60_000 });
        assert.deepStrictEqual(await h2.source.rows(CHANNEL), ['keep one', 'deleted secret', 'keep three']);
        rows = [
            row({ id: 1, user_id: 101, username: 'alice', message: 'keep one', timestamp: sqlTs(NOW - 3_000) }),
            row({ id: 3, user_id: 103, username: 'carol', message: 'keep three', timestamp: sqlTs(NOW - 1_000) }),
        ];
        assert.deepStrictEqual(await h2.source.rows(CHANNEL), [], 'deleted row drops below 3 viewers');
        assert.ok(!JSON.stringify(h2.source.debugState()).includes('deleted secret'));

        // Expiry metadata / auto-delete appears on a row after it was cached: next call drops it.
        let rows3 = threeRows(NOW, ['fresh one', 'fresh two', 'fresh three']);
        const h3 = harness({ read: async () => rows3, ttlMs: 10 * 60_000 });
        assert.deepStrictEqual(await h3.source.rows(CHANNEL), ['fresh one', 'fresh two', 'fresh three']);
        rows3 = rows3.map((r, i) => (i === 1 ? { ...r, auto_delete_at: sqlTs(NOW - 1) } : r));
        assert.deepStrictEqual(await h3.source.rows(CHANNEL), [], 'row expired after cache is not returned');

        // Opt-out predicate revokes a viewer after cache was stored: next call excludes their text.
        let optedOut = new Set();
        let rows4 = threeRows(NOW, ['optout keep one', 'optout secret two', 'optout keep three']);
        const h4 = harness({
            read: async () => rows4,
            ttlMs: 10 * 60_000,
            opts: { isOptedOut: async (viewerKey) => optedOut.has(viewerKey) },
        });
        assert.deepStrictEqual(await h4.source.rows(CHANNEL), ['optout keep one', 'optout secret two', 'optout keep three']);
        optedOut = new Set(['u:102']);
        assert.deepStrictEqual(await h4.source.rows(CHANNEL), [], 'opted-out viewer dropped from threshold');
        assert.ok(!JSON.stringify(h4.source.debugState()).includes('optout secret'));
    });

    await check('cache: late read uses completion/current now and never returns expired text', async () => {
        const gate = deferred();
        const h = harness({ read: async () => await gate.promise, ttlMs: 120_000 });
        const pending = h.source.rows(CHANNEL);
        await waitFor(() => h.readCalls.length === 1, 'slow read to start');
        h.advance(WINDOW + 10_000);
        gate.resolve({ messages: threeRows(NOW, ['late one', 'late two', 'late three']) });
        assert.deepStrictEqual(await pending, [], 'rows outside completion window are not returned');
        assert.strictEqual(h.source.debugState().cache[0] ? h.source.debugState().cache[0].summary.count : 0, 0);
        assert.ok(!JSON.stringify(h.source.debugState()).includes('late one'));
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
        const h = harness({ ttlMs: 1000 });
        assert.deepStrictEqual(await h.source.rows(CHANNEL), ['first line', 'second line', 'third line']);
        assert.strictEqual(h.source.size(), 1);
        h.setRead(async () => { throw new Error('chat down'); });
        assert.deepStrictEqual(await h.source.rows(CHANNEL), [], 'throw after good cache returns [] not stale rows');
        assert.strictEqual(h.source.size(), 0, 'failed refresh drops the old entry');
        h.setRead(async () => null);
        assert.deepStrictEqual(await h.source.rows(CHANNEL), [], 'null after outage returns []');
        assert.strictEqual(h.source.size(), 0);
        h.setRead(async () => ({ messages: { bad: true } }));
        assert.deepStrictEqual(await h.source.rows(CHANNEL), [], 'non-array after outage returns []');
        assert.strictEqual(h.source.size(), 0);
        h.setRead(async () => threeRows(NOW, ['back one', 'back two', 'back three']));
        assert.deepStrictEqual(await h.source.rows(CHANNEL), ['back one', 'back two', 'back three']);
        assert.strictEqual(h.source.size(), 1);
    });

    await check('cache: error on larger request after smaller summary returns [] and drops it', async () => {
        const h = harness({ ttlMs: 1000, read: async () => threeRows(NOW, ['one', 'two', 'three']) });
        assert.deepStrictEqual(await h.source.rows(CHANNEL, { maxRows: 10 }), ['one', 'two', 'three']);
        assert.strictEqual(h.readCalls.length, 1);
        h.setRead(async () => { throw new Error('down'); });
        assert.deepStrictEqual(await h.source.rows(CHANNEL, { maxRows: 60 }), [], 'failed larger read returns []');
        assert.strictEqual(h.source.size(), 0);
        h.setRead(async () => threeRows(NOW, ['fresh one', 'fresh two', 'fresh three']));
        assert.deepStrictEqual(await h.source.rows(CHANNEL, { maxRows: 60 }), ['fresh one', 'fresh two', 'fresh three']);
        assert.strictEqual(h.readCalls.length, 3);
    });

    await check('cache: empty successful read stores aggregate summary only and next call reads fresh', async () => {
        let result = threeRows(NOW, ['old one', 'old two', 'old three']);
        const h = harness({ read: async () => result, ttlMs: 100 });
        assert.deepStrictEqual(await h.source.rows(CHANNEL), ['old one', 'old two', 'old three']);
        result = [];
        assert.deepStrictEqual(await h.source.rows(CHANNEL), [], 'empty fresh read returns []');
        assert.strictEqual(h.source.size(), 1);
        assert.strictEqual(h.source.debugState().cache[0].summary.count, 0);
        assert.deepStrictEqual(await h.source.rows(CHANNEL), []);
        assert.strictEqual(h.readCalls.length, 3, 'empty summary is not served as a cached read');
        result = threeRows(NOW, ['fresh one', 'fresh two', 'fresh three']);
        assert.deepStrictEqual(await h.source.rows(CHANNEL), ['fresh one', 'fresh two', 'fresh three']);
        assert.strictEqual(h.readCalls.length, 4);
        const coldEmpty = harness({ read: async () => [] });
        assert.deepStrictEqual(await coldEmpty.source.rows(CHANNEL), []);
        assert.strictEqual(coldEmpty.source.size(), 1);
        assert.deepStrictEqual(await coldEmpty.source.rows(CHANNEL), []);
        assert.strictEqual(coldEmpty.readCalls.length, 2, 'cold empty still asks Chat fresh');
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
            readMessages: async (query, context2) => {
                if (!gated) return { messages: threeRowsFor(context2.channelUserId, query.stream_id, NOW, ['a', 'b', 'c']) };
                const gate = deferred();
                gates.set(context2.channelUserId, gate);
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
        const newerChars = h.source.debugState().cache[0].summary.chars;
        gates[0].resolve({ messages: threeRows(NOW, ['old long one', 'old long two', 'old long three']) });
        assert.deepStrictEqual(await older, [], 'late older read returns []');
        assert.strictEqual(h.source.size(), 1);
        assert.strictEqual(h.source.debugState().cache[0].summary.chars, newerChars, 'newer summary preserved');
        assert.ok(!JSON.stringify(h.source.debugState()).includes('old long'));
        h.setRead(async () => threeRows(NOW, ['fresh now one', 'fresh now two', 'fresh now three']));
        assert.deepStrictEqual(await h.source.rows(CHANNEL), ['fresh now one', 'fresh now two', 'fresh now three']);
        assert.strictEqual(h.readCalls.length, 3);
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
        assert.strictEqual(h.source.debugState().cache[0].summary.chars, 23);
    });

    await check('cache: timestamp is fetch start so a slow read summary expires on schedule', async () => {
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
        assert.strictEqual(h.source.size(), 1, 'summary stored before fetch-start TTL');
        h.setRead(async () => threeRows(NOW, ['newer one', 'newer two', 'newer three']));
        h.advance(40);
        assert.deepStrictEqual(await h.source.rows(CHANNEL), ['newer one', 'newer two', 'newer three']);
        assert.strictEqual(h.readCalls.length, 2, 'expired summary is replaced by a fresh read');
    });

    await check('cache: read completing at/after TTL is not stored and next call re-reads', async () => {
        const gate = deferred();
        const h = harness({ read: async () => await gate.promise, ttlMs: 100 });
        const pending = h.source.rows(CHANNEL);
        await waitFor(() => h.readCalls.length === 1, 'slow read to start');
        h.advance(100);
        gate.resolve({ messages: threeRows(NOW, ['late one', 'late two', 'late three']) });
        assert.deepStrictEqual(await pending, ['late one', 'late two', 'late three']);
        assert.strictEqual(h.source.size(), 0, 'already-expired summary not cached');
        h.setRead(async () => threeRows(NOW, ['fresh one', 'fresh two', 'fresh three']));
        assert.deepStrictEqual(await h.source.rows(CHANNEL), ['fresh one', 'fresh two', 'fresh three']);
        assert.strictEqual(h.readCalls.length, 2);
    });

    await check('source: maxRows override is bounded, threshold-safe and queries Chat limits 40..500', async () => {
        const h = harness({ ttlMs: 10_000 });
        assert.deepStrictEqual(await h.source.rows(CHANNEL, { maxRows: 10 }), ['first line', 'second line', 'third line']);
        assert.strictEqual(h.readCalls[0].query.limit, 40, 'Chat limit floor is 40');
        assert.deepStrictEqual(await h.source.rows(CHANNEL, { maxRows: 2 }), [], 'maxRows below 3 viewers returns []');
        assert.strictEqual(h.readCalls.length, 1, 'maxRows below threshold does not read Chat');
        assert.deepStrictEqual(await h.source.rows(CHANNEL, { maxRows: 1 }), [], 'maxRows 1 returns []');
        assert.deepStrictEqual(await h.source.rows(CHANNEL, { maxRows: 60 }), ['first line', 'second line', 'third line']);
        assert.strictEqual(h.readCalls[1].query.limit, 60, 'maxRows override reads with its limit');
        await h.source.rows(CHANNEL, { maxRows: 1000 });
        assert.strictEqual(h.readCalls[2].query.limit, 500, 'Chat limit ceiling is 500');
        const heavy = [
            row({ id: 1, user_id: 101, message: 'b1', timestamp: sqlTs(NOW - 10_000) }),
            row({ id: 2, user_id: 102, message: 'c1', timestamp: sqlTs(NOW - 9_000) }),
            ...Array.from({ length: 10 }, (_, i) => row({ id: 10 + i, user_id: 103, message: `a${i + 1}`, timestamp: sqlTs(NOW - 8_000 + i * 500) })),
        ];
        const h2 = harness({ read: async () => heavy, ttlMs: 1000 });
        assert.deepStrictEqual(await h2.source.rows(CHANNEL, { maxRows: 4 }), ['b1', 'c1', 'a9', 'a10']);
    });

    await check('cache: per-channel LRU eviction bounds cache/tracking; evicted channel re-reads cleanly', async () => {
        const broadcasts = (id) => ({ id: 700 + id, user_id: id, is_live: 1 });
        const calls = [];
        const source = createStyleSource({
            maxChannels: 3,
            ttlMs: 10_000,
            now: () => NOW,
            resolveBroadcast: async (id) => broadcasts(id),
            isAiDerivationEnabled: async () => true,
            readMessages: async (query, context2) => {
                calls.push(context2.channelUserId);
                return { messages: threeRowsFor(context2.channelUserId, query.stream_id, NOW, [`c${context2.channelUserId} a`, `c${context2.channelUserId} b`, `c${context2.channelUserId} c`]) };
            },
        });
        for (let id = 1; id <= 12; id++) {
            assert.deepStrictEqual(await source.rows(id), [`c${id} a`, `c${id} b`, `c${id} c`]);
            assert.ok(source.size() <= 3, 'cache stays <= maxChannels');
            const state = source.debugState();
            assert.ok(state.tracking.latestSequence <= 3, 'latestSequence bound');
            assert.ok(state.tracking.lastStreamByChannel <= 3, 'lastStream bound');
            assert.ok(state.tracking.channelVersions <= 3, 'channel versions bound');
        }
        assert.deepStrictEqual(calls, [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12], 'every read is fresh');
        assert.strictEqual(source.debugState().tracking.latestSequence, 0, 'completed reads clean sequence tokens');
        const cacheIds = source.debugState().cache.map((entry) => entry.channelId);
        assert.deepStrictEqual(cacheIds, [10, 11, 12], 'LRU keeps the most recent channels');
        assert.deepStrictEqual(await source.rows(1), ['c1 a', 'c1 b', 'c1 c'], 'evicted channel re-reads cleanly');
        assert.strictEqual(calls[calls.length - 1], 1);
        const after = source.debugState();
        assert.ok(after.cache.length <= 3 && after.tracking.lastStreamByChannel <= 3 && after.tracking.latestSequence <= 3);
        assert.deepStrictEqual(after.cache.map((entry) => entry.channelId), [11, 12, 1]);
    });

    await check('cache: invalidate/clear/size/botNames variant isolation still work', async () => {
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
        assert.deepStrictEqual(await h.source.rows(CHANNEL, { botNames: ['botone'] }),
            ['first line', 'second line', 'third line', 'bot two says']);
        assert.strictEqual(h.source.debugState().cache.length, 2, 'botNames variants keyed canonical (case insensitive)');
        assert.deepStrictEqual(await h.source.rows(CHANNEL, { botNames: ['BOTTWO', 'BotOne'] }),
            ['first line', 'second line', 'third line']);
        assert.deepStrictEqual(await h.source.rows(CHANNEL, { botNames: [] }), [
            'first line', 'second line', 'third line', 'bot one says', 'bot two says',
        ]);
        h.source.invalidate(CHANNEL);
        assert.strictEqual(h.source.size(), 0, 'invalidate clears every botNames variant for the channel');

        const multi = harness({
            broadcast: async (id) => ({ id: 700 + id, user_id: id, is_live: 1 }),
            read: async (query, context2) => ({ messages: threeRowsFor(context2.channelUserId, query.stream_id, NOW, [`u${context2.channelUserId} 1`, `u${context2.channelUserId} 2`, `u${context2.channelUserId} 3`]) }),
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

    // ── finding 4: per-channel cancellation context ───────────────────────────
    await check('source: unrelated channel invalidate does not cancel active channel valid read; target does', async () => {
        const gates = new Map();
        const broadcasts = { 42: { id: 700, user_id: 42, is_live: 1 }, 43: { id: 701, user_id: 43, is_live: 1 } };
        const source = createStyleSource({
            ttlMs: 1000,
            now: () => NOW,
            resolveBroadcast: async (id) => broadcasts[id],
            isAiDerivationEnabled: async () => true,
            readMessages: async (query, context2) => {
                const gate = deferred();
                gates.set(context2.channelUserId, gate);
                return await gate.promise;
            },
        });
        const p42 = source.rows(42);
        await waitFor(() => gates.has(42), 'channel 42 read pending');
        source.invalidate(43); // unrelated offline/errored channel
        gates.get(42).resolve({ messages: threeRowsFor(42, 700, NOW, ['ok42 one', 'ok42 two', 'ok42 three']) });
        assert.deepStrictEqual(await p42, ['ok42 one', 'ok42 two', 'ok42 three'],
            'unrelated channel invalidate does not cancel valid in-flight read');
        assert.strictEqual(source.size(), 1, 'valid read summary stored');

        gates.clear();
        const p43 = source.rows(43);
        await waitFor(() => gates.has(43), 'channel 43 read pending');
        source.invalidate(43);
        gates.get(43).resolve({ messages: threeRowsFor(43, 701, NOW, ['target one', 'target two', 'target three']) });
        assert.deepStrictEqual(await p43, [], 'target channel invalidate cancels its in-flight read');
        assert.strictEqual(source.debugState().tracking.latestSequence, 0);
        assert.ok(!JSON.stringify(source.debugState()).includes('target one'));
    });

    await check('cache: disallowed raw row text never appears in cached state (aggregate-only cache)', async () => {
        const raw = [
            ...threeRows(NOW, ['keep one', 'keep two', 'keep three']),
            row({ id: 400, user_id: 101, message: 'keep one again', timestamp: sqlTs(NOW - 500) }),
            row({ id: 401, user_id: CHANNEL, message: 'OWNER SECRET', timestamp: sqlTs(NOW - 400) }),
            row({ id: 402, user_id: 301, source_platform: 'ai', message: 'AI SECRET', timestamp: sqlTs(NOW - 300) }),
            row({ id: 403, user_id: 302, message: 'DONATION SECRET', message_type: 'donation', timestamp: sqlTs(NOW - 200) }),
            row({ id: 404, user_id: 303, is_filtered: 1, message: 'FILTERED SECRET', timestamp: sqlTs(NOW - 100) }),
            row({ id: 405, user_id: 304, metadata: '{"opted_out":true}', message: 'OPTOUT SECRET', timestamp: sqlTs(NOW - 50) }),
        ];
        const h = harness({ read: async () => raw, ttlMs: 1000 });
        const first = await h.source.rows(CHANNEL);
        assert.deepStrictEqual(first, ['keep one', 'keep two', 'keep three', 'keep one again']);
        const state = JSON.stringify(h.source.debugState());
        for (const secret of ['keep one', 'OWNER SECRET', 'AI SECRET', 'DONATION SECRET', 'FILTERED SECRET', 'OPTOUT SECRET']) {
            assert.ok(!state.includes(secret), `cache state has no verbatim/disallowed text: ${secret}`);
        }
        const second = await h.source.rows(CHANNEL);
        assert.deepStrictEqual(second, first);
        assert.strictEqual(h.readCalls.length, 2, 'fresh Chat read each call');
        assert.ok(second.every((line) => typeof line === 'string' && !/SECRET|OWNER|AI |DONATION|FILTERED|OPTOUT/.test(line)));
    });

    await check('source: only the final scoped Chat eligibility response can return text', async () => {
        const db = require('../server/db/database');
        const client = require('../server/chat/chat-client');
        const originals = [db.getCurrentPublishedStyleBroadcast, db.isAiDerivationEnabledStrict, client.readViewerStyleMessages, client.readMessages];
        db.getCurrentPublishedStyleBroadcast = async () => LIVE;
        db.isAiDerivationEnabledStrict = async () => true;
        let ordinaryReads = 0;
        client.readMessages = async () => { ordinaryReads++; throw new Error('ordinary history must not be used'); };
        try {
            const initial = threeRows(NOW);
            const cases = [
                ['removed or opted out', initial.slice(1), []],
                ['filtered', [{...initial[0], is_filtered:1}, ...initial.slice(1)], []],
                ['expired', [{...initial[0], auto_delete_at:isoTs(NOW)}, ...initial.slice(1)], []],
                ['changed', [{...initial[0], message:'fresh edit'}, ...initial.slice(1)], ['fresh edit','second line','third line']],
                ['unavailable', null, []],
            ];
            for (const [label, final, expected] of cases) {
                let reads = 0;
                const started = deferred();
                const first = deferred();
                client.readViewerStyleMessages = async () => {
                    if (++reads === 1) { started.resolve(); return await first.promise; }
                    return final && {messages:final};
                };
                const source = createStyleSource({ now: () => NOW, ttlMs: 1000 });
                const pending = source.rows(CHANNEL);
                await started.promise;
                first.resolve({messages:initial});
                assert.deepStrictEqual(await pending, expected, label);
                assert.strictEqual(reads, 2, label);
                assert.ok(!JSON.stringify(source.debugState()).includes('first line'));
            }
            assert.strictEqual(ordinaryReads, 0);
        } finally {
            [db.getCurrentPublishedStyleBroadcast, db.isAiDerivationEnabledStrict, client.readViewerStyleMessages, client.readMessages] = originals;
        }
    });

    await check('source: only the Live handoff check follows the final Chat snapshot', async () => {
        const order = [];
        let consentCalls = 0;
        let chatRows = threeRows(NOW, ['stale one', 'stale two', 'stale three']);
        const source = createStyleSource({
            now: () => NOW,
            ttlMs: 1000,
            resolveBroadcast: async () => { order.push('broadcast'); return LIVE; },
            isAiDerivationEnabled: async () => {
                consentCalls++;
                order.push('consent');
                // The permission check that follows the initial read observes an author opt-out / filter /
                // relay hide; the final snapshot after it must be the one returned.
                if (consentCalls === 4) chatRows = threeRows(NOW, ['fresh one', 'fresh two', 'fresh three']);
                return true;
            },
            readMessages: async () => { order.push('initial-read'); return { messages: chatRows }; },
            revalidateMessages: async () => { order.push('final-read'); return { messages: chatRows }; },
        });
        assert.deepStrictEqual(await source.rows(CHANNEL), ['fresh one', 'fresh two', 'fresh three']);
        const tail = order.slice(order.indexOf('final-read') + 1);
        assert.deepStrictEqual(tail.slice().sort(), ['broadcast', 'consent'],
            'after the final Chat snapshot only one creator-consent and one broadcast lookup run');
        assert.strictEqual(order.filter((x) => x === 'final-read').length, 1);

        // If Chat's final snapshot is unavailable/ineligible, no stale earlier text is returned or cached.
        let finalOk = true;
        const source2 = createStyleSource({
            now: () => NOW,
            ttlMs: 1000,
            isAiDerivationEnabled: async () => true,
            resolveBroadcast: async () => LIVE,
            readMessages: async () => ({ messages: threeRows(NOW, ['keep one', 'keep two', 'keep three']) }),
            revalidateMessages: async () => (finalOk ? { messages: threeRows(NOW, ['new one', 'new two', 'new three']) } : { messages: [] }),
        });
        assert.deepStrictEqual(await source2.rows(CHANNEL), ['new one', 'new two', 'new three']);
        finalOk = false;
        assert.deepStrictEqual(await source2.rows(CHANNEL), [], 'empty final snapshot never falls back to the earlier read');
        assert.ok(!JSON.stringify(source2.debugState()).includes('keep one'));
    });

    await check('handoff: creator opt-out, End or broadcast replacement during the final Chat read discards it', async () => {
        const db = require('../server/db/database');
        const client = require('../server/chat/chat-client');
        const originals = [db.getCurrentPublishedStyleBroadcast, db.isAiDerivationEnabledStrict, client.readViewerStyleMessages];
        try {
            const cases = [
                ['nothing changed (control)', null, ['first line', 'second line', 'third line']],
                ['creator opt-out, broadcast row still cached', (live) => { live.consent = false; }, []],
                ['creator opt-out, broadcast query sees it', (live) => { live.consent = false; live.broadcast = null; }, []],
                ['End', (live) => { live.broadcast = null; }, []],
                ['ended row', (live) => { live.broadcast = { ...LIVE, is_live: 0, ended_at: sqlTs(NOW) }; }, []],
                ['made private', (live) => { live.broadcast = { ...LIVE, visibility: 'private' }; }, []],
                ['broadcast replacement', (live) => { live.broadcast = { ...LIVE, id: STREAM + 1 }; }, []],
                ['consent lookup fails', (live) => { live.consent = new Error('db down'); }, []],
                ['broadcast lookup fails', (live) => { live.broadcast = new Error('db down'); }, []],
            ];
            for (const [label, change, expected] of cases) {
                const live = { consent: true, broadcast: LIVE };
                db.isAiDerivationEnabledStrict = async () => { if (live.consent instanceof Error) throw live.consent; return live.consent; };
                db.getCurrentPublishedStyleBroadcast = async () => { if (live.broadcast instanceof Error) throw live.broadcast; return live.broadcast; };
                let reads = 0;
                const finalStarted = deferred();
                const finalGate = deferred();
                client.readViewerStyleMessages = async () => {
                    if (++reads === 1) return { messages: threeRows(NOW) };
                    finalStarted.resolve();
                    return await finalGate.promise;
                };
                const source = createStyleSource({ now: () => NOW, ttlMs: 1000 });
                const pending = source.rows(CHANNEL);
                await finalStarted.promise;
                if (change) change(live);
                finalGate.resolve({ messages: threeRows(NOW) });
                assert.deepStrictEqual(await pending, expected, label);
                assert.strictEqual(reads, 2, label);
                if (expected.length) {
                    assert.strictEqual(source.size(), 1, `${label}: summary stored`);
                } else {
                    assert.strictEqual(source.size(), 0, `${label}: channel cache dropped`);
                    assert.strictEqual(source.debugState().tracking.lastStreamByChannel, 0, `${label}: channel state dropped`);
                }
                assert.ok(!JSON.stringify(source.debugState()).includes('first line'), label);
            }
        } finally {
            [db.getCurrentPublishedStyleBroadcast, db.isAiDerivationEnabledStrict, client.readViewerStyleMessages] = originals;
        }

        // Injected authorities: the same handoff check runs after an injected final snapshot.
        for (const [label, change] of [
            ['injected creator opt-out', (live) => { live.consent = false; }],
            ['injected End', (live) => { live.broadcast = null; }],
            ['injected replacement', (live) => { live.broadcast = { ...LIVE, id: STREAM + 2 }; }],
        ]) {
            const live = { consent: true, broadcast: LIVE };
            const finalStarted = deferred();
            const finalGate = deferred();
            const source = createStyleSource({
                now: () => NOW,
                ttlMs: 1000,
                isAiDerivationEnabled: async () => live.consent,
                resolveBroadcast: async () => live.broadcast,
                readMessages: async () => ({ messages: threeRows(NOW) }),
                revalidateMessages: async () => { finalStarted.resolve(); return await finalGate.promise; },
            });
            const pending = source.rows(CHANNEL);
            await finalStarted.promise;
            change(live);
            finalGate.resolve({ messages: threeRows(NOW) });
            assert.deepStrictEqual(await pending, [], label);
            assert.strictEqual(source.size(), 0, label);
        }
    });

    await check('handoff: three distinct eligible viewers must remain after author changes and expiry', async () => {
        const db = require('../server/db/database');
        const client = require('../server/chat/chat-client');
        const originals = [db.getCurrentPublishedStyleBroadcast, db.isAiDerivationEnabledStrict, client.readViewerStyleMessages];
        const fourRows = () => [
            ...threeRows(NOW),
            row({ id: 4, user_id: 104, username: 'dave', message: 'fourth line', timestamp: sqlTs(NOW - 500) }),
        ];
        // Each change applies to one viewer (by user id) in the final Chat snapshot.
        const changes = {
            'author opt-out (row withheld)': () => null,
            'edit to an unusable message': (r) => ({ ...r, message: '   ' }),
            'deletion': (r) => ({ ...r, is_deleted: 1 }),
            'moderation (filtered)': (r) => ({ ...r, is_filtered: 1 }),
            'moderation (hidden marker)': (r) => ({ ...r, metadata: '{"moderation_hidden":true}' }),
            'relay hide (row withheld)': () => null,
            'expiry': (r) => ({ ...r, auto_delete_at: sqlTs(NOW - 1_000) }),
        };
        const apply = (rows, ids, fn) => rows.flatMap((r) => (ids.includes(r.user_id) ? [fn(r)].filter(Boolean) : [r]));
        try {
            db.isAiDerivationEnabledStrict = async () => true;
            db.getCurrentPublishedStyleBroadcast = async () => LIVE;
            for (const [label, fn] of Object.entries(changes)) {
                for (const [ids, expected] of [
                    [[104], ['first line', 'second line', 'third line']],
                    [[103, 104], []],
                ]) {
                    let reads = 0;
                    client.readViewerStyleMessages = async () => ({ messages: ++reads === 1 ? fourRows() : apply(fourRows(), ids, fn) });
                    const source = createStyleSource({ now: () => NOW, ttlMs: 1000 });
                    assert.deepStrictEqual(await source.rows(CHANNEL), expected, `${label}, viewers ${ids.join('+')} changed`);
                    assert.strictEqual(reads, 2, label);
                }
            }
            // An edit keeps the viewer and returns the edited text, never the earlier one.
            let reads = 0;
            client.readViewerStyleMessages = async () => ({ messages: ++reads === 1 ? threeRows(NOW)
                : apply(threeRows(NOW), [101], (r) => ({ ...r, message: 'edited line' })) });
            assert.deepStrictEqual(await createStyleSource({ now: () => NOW, ttlMs: 1000 }).rows(CHANNEL),
                ['edited line', 'second line', 'third line']);

            // Expiry and the 60-second window are judged at handoff, after the Live check returns.
            let clock = NOW;
            let handoff = false;
            reads = 0;
            client.readViewerStyleMessages = async () => {
                reads++;
                if (reads === 2) handoff = true;
                const rows = threeRows(NOW);
                rows[2] = { ...rows[2], auto_delete_at: sqlTs(NOW + 1_000) };
                return { messages: rows };
            };
            db.getCurrentPublishedStyleBroadcast = async () => { if (handoff) clock = NOW + 2_000; return LIVE; };
            assert.deepStrictEqual(await createStyleSource({ now: () => clock, ttlMs: 1000 }).rows(CHANNEL), [],
                'a row expiring while the handoff check runs leaves two viewers: nothing is returned');
        } finally {
            [db.getCurrentPublishedStyleBroadcast, db.isAiDerivationEnabledStrict, client.readViewerStyleMessages] = originals;
        }
    });

    await check('reader stays off: no server module wires the style source', async () => {
        const fs = require('fs');
        const path = require('path');
        const root = path.join(__dirname, '..', 'server');
        const users = [];
        const walk = (dir) => {
            for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
                const full = path.join(dir, entry.name);
                if (entry.isDirectory()) walk(full);
                else if (entry.name.endsWith('.js') && /style-source|createStyleSource/.test(fs.readFileSync(full, 'utf8'))) users.push(path.relative(root, full));
            }
        };
        walk(root);
        assert.deepStrictEqual(users, [path.join('ai', 'viewers', 'style-source.js')],
            'nothing calls the style source until it is switched on deliberately');
    });

    await check('source: older pending lookup cannot override newer result or cancel another channel variant', async () => {
        const gate = deferred(), started = deferred();
        let calls = 0;
        const h = harness({broadcast:async () => {
            if (++calls === 1) { started.resolve(); return await gate.promise; }
            return LIVE;
        }});
        const old = h.source.rows(CHANNEL, {botNames:['previous variant']});
        await started.promise;
        assert.deepStrictEqual(await h.source.rows(CHANNEL,{botNames:['new variant']}), ['first line','second line','third line']);
        gate.resolve(null);
        assert.deepStrictEqual(await old, []);
        assert.strictEqual(h.source.size(),1);
        assert.strictEqual(h.readCalls.length,1);

        const waitOther = deferred(), enteredOther = deferred();
        const s = createStyleSource({
            now:() => NOW, ttlMs:1000, maxChannels:2,
            isAiDerivationEnabled:async () => true,
            resolveBroadcast:async(id) => ({...LIVE, id:STREAM+id, user_id:id}),
            readMessages:async(q, ctx) => {
                if (ctx.channelUserId === CHANNEL+1) { enteredOther.resolve(); await waitOther.promise; }
                return threeRowsFor(ctx.channelUserId, q.stream_id, NOW);
            },
        });
        const parallel = s.rows(CHANNEL+1);
        await enteredOther.promise;
        for (const variant of ['one','two','three']) assert.deepStrictEqual(await s.rows(CHANNEL,{botNames:[variant]}), ['one','two','three']);
        waitOther.resolve();
        assert.deepStrictEqual(await parallel,['one','two','three']);
        assert.ok(s.debugState().tracking.lastStreamByChannel <= 2);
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

    if (failures.length) {
        for (const failure of failures) console.error(`FAIL ${failure.name}: ${failure.message}`);
        console.error(`ai viewers style source: ${failures.length} check(s) failed`);
        process.exit(1);
    }
    console.log('ai viewers style source: all checks passed');
}

main().catch((err) => { console.error(err); process.exit(1); });
