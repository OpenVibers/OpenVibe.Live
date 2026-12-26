'use strict';
// AI at work (plan-ai-activity-1217 step 3, Live producer): when the AI cuts a clip of a public
// stream, Live queues one INTERNAL ai.activity event (kind ai_clip) for Network's rollups. Raw
// ai.activity is never public (pinned contract): visibility internal, actor and subject are the
// service itself (never the clip), and a fresh random trace_id per event. Deduplicated clips are
// somebody else's work and unlisted clips are not public activity: neither emits. The payload actor
// is always null and the envelope carries no titles, descriptions, stream or clip ids. Publishing
// stays off unless AI_ACTIVITY_PUBLISH=on. A failing outbox never breaks clipping.
// What Live asked for is not what Media made (review of 5dfe1b3f): the event waits for Media to
// confirm a ready, public clip, in its answer or its clip.ready event, and each clip counts once.
//   node --import ./test/helpers/pg-preload.mjs test/ai-activity-live.test.js
const assert = require('assert');
const crypto = require('crypto');
const { EVENT_TYPE, minuteFloor, activityEnabled, envelopeFor, emitAiClipActivity, onClipReady } = require('../server/ai/ai-activity');

const READY = (id, extra = {}) => ({ id, status: 'ready', visibility: 'public', audience: 'public', is_public: true, auto_generated: true, ...extra });

(async () => {
    assert.strictEqual(EVENT_TYPE, 'ai.activity');
    assert.strictEqual(minuteFloor('2026-12-19T21:04:37.891Z'), '2026-12-19T21:04:00Z', 'timestamps round down to the minute');

    // The envelope: only service names and the minute, never the clip. The privacy check reads the structured fields
    // with the random trace_id left out: a trace that happens to contain the clip's digits ("…1203…", about one in
    // 1,700 traces) made the old whole-envelope string check fail an envelope that has no clip id.
    const STRUCTURED = {
        event_type: 'ai.activity',
        actor: { type: 'service', id: 'live' },
        subject: { type: 'service', id: 'live' },
        visibility: 'internal',
        priority: 'low',
        payload: { kind: 'ai_clip', site: 'live', at: '2026-12-19T21:04:00Z', counts: { actions: 1 }, actor: null },
    };
    const env = envelopeFor({ clipId: 1203, at: '2026-12-19T21:04:37Z' });
    assert.match(env.trace_id, /^[0-9a-f]{32}$/, 'a fresh random trace_id, unlinkable to sibling events');
    const { trace_id: _trace, ...rest } = env;
    assert.deepStrictEqual(rest, STRUCTURED, 'raw ai.activity is internal and names the service, never the clip');
    assert.ok(!JSON.stringify(rest).includes('1203'), 'the clip id never leaves Live');
    assert.notStrictEqual(envelopeFor({ clipId: 1203 }).trace_id, envelopeFor({ clipId: 1203 }).trace_id, 'each event gets its own trace_id');
    // The check holds whatever the random trace says, a trace with the clip's digits included.
    {
        const realRandom = crypto.randomBytes;
        crypto.randomBytes = (n) => Buffer.from('0000120300001203000012030000abcd'.slice(0, n * 2), 'hex');
        try {
            const { trace_id: t, ...fields } = envelopeFor({ clipId: 1203, at: '2026-12-19T21:04:37Z' });
            assert.ok(t.includes('1203'), 'the trace carries the digits');
            assert.deepStrictEqual(fields, STRUCTURED);
            assert.ok(!JSON.stringify(fields).includes('1203'), 'no clip id in the structured fields, whatever the trace');
        } finally { crypto.randomBytes = realRandom; }
    }
    assert.strictEqual(envelopeFor({ clipId: 'abc' }), null);
    assert.strictEqual(envelopeFor({}), null);

    // A fake inbox with the SDK's once() contract: a receipt per key, given back when fn throws.
    const rig = (enqueueImpl) => {
        const sent = [];
        const receipts = new Set();
        let kicks = 0;
        const events = {
            enqueue: enqueueImpl || (async (e) => { sent.push(e); return e; }),
            kick: () => { kicks++; },
        };
        const inbox = {
            async once(consumer, key, fn) {
                const k = `${consumer}|${key}`;
                if (receipts.has(k)) return { duplicate: true };
                receipts.add(k);
                try { return { duplicate: false, result: await fn() }; } catch (e) { receipts.delete(k); throw e; }
            },
        };
        return { sent, events, inbox, receipts, kicks: () => kicks };
    };

    // A ready, public AI clip Media confirms emits exactly once, then kicks; the same clip never counts again.
    {
        const { sent, events, inbox, kicks } = rig();
        const ok = await emitAiClipActivity({ clip: READY(55), requested: 'public', at: '2026-12-19T21:04:37Z' }, { events, inbox, enabled: true });
        assert.strictEqual(ok, true);
        assert.strictEqual(sent.length, 1);
        assert.deepStrictEqual(sent[0].payload, { kind: 'ai_clip', site: 'live', at: '2026-12-19T21:04:00Z', counts: { actions: 1 }, actor: null });
        assert.strictEqual(kicks(), 1);
        assert.strictEqual(await emitAiClipActivity({ clip: READY(55), requested: 'public' }, { events, inbox, enabled: true }), false, 'once per clip');
        assert.strictEqual(sent.length, 1);
        assert.strictEqual(kicks(), 1);
    }

    // Never confirmed public work, never an event. `visibility: 'public'` is what the old emitter trusted (Live's
    // request); Media's own fields decide now.
    for (const [label, clip, requested] of [
        ['deduplicated clip', READY(55, { deduplicated: true }), 'public'],
        ['Media lowered it to private (recording made private after Live read it)', READY(55, { visibility: 'private', audience: 'private', is_public: false }), 'public'],
        ['Media lowered it to unlisted', READY(55, { visibility: 'unlisted', audience: 'link', is_public: false }), 'public'],
        ['still processing (the cut can fail)', { id: 55, status: 'processing', job_id: 9 }, 'public'],
        ['processing, public on paper', { id: 55, status: 'processing', visibility: 'public' }, 'public'],
        ['failed cut', READY(55, { status: 'failed' }), 'public'],
        ['shared with members only', READY(55, { audience: 'members' }), 'public'],
        ['Media says a person made it', READY(55, { auto_generated: false }), 'public'],
        ['asked unlisted', READY(55), 'unlisted'],
        ['asked private', READY(55), 'private'],
        ['no clip', null, 'public'],
        ['non-numeric clip id', READY('x1'), 'public'],
    ]) {
        const { sent, events, inbox } = rig();
        assert.strictEqual(await emitAiClipActivity({ clip, requested, visibility: 'public' }, { events, inbox, enabled: true }), false, label);
        assert.strictEqual(sent.length, 0, label);
    }

    // The first ready word decides: a clip ready but private is settled for good, and a later clip.ready that says
    // public (the owner published it, a trim re-cut it) never makes it AI activity.
    {
        const { sent, events, inbox } = rig();
        assert.strictEqual(await emitAiClipActivity({ clip: READY(56, { visibility: 'private', audience: 'private', is_public: false }), requested: 'public' }, { events, inbox, enabled: true }), false);
        assert.strictEqual(await emitAiClipActivity({ clip: READY(56), requested: 'public' }, { events, inbox, enabled: true }), false, 'decided at its first ready');
        assert.strictEqual(sent.length, 0);
        // A processing answer settles nothing: the clip is decided when it is ready.
        assert.strictEqual(await emitAiClipActivity({ clip: { id: 57, status: 'processing' }, requested: 'public' }, { events, inbox, enabled: true }), false);
        assert.strictEqual(await emitAiClipActivity({ clip: READY(57), requested: 'public' }, { events, inbox, enabled: true }), true);
        assert.strictEqual(sent.length, 1);
    }

    // AI_ACTIVITY_PUBLISH is off by default: nothing is queued until it is switched on.
    {
        const saved = process.env.AI_ACTIVITY_PUBLISH;
        try {
            delete process.env.AI_ACTIVITY_PUBLISH;
            assert.strictEqual(activityEnabled(), false, 'off by default');
            assert.strictEqual(activityEnabled({ AI_ACTIVITY_PUBLISH: 'true' }), false, 'only the exact value on switches it on');
            assert.strictEqual(activityEnabled({ AI_ACTIVITY_PUBLISH: 'on' }), true);
            const { sent, events, inbox, receipts, kicks } = rig();
            assert.strictEqual(await emitAiClipActivity({ clip: READY(55), requested: 'public' }, { events, inbox }), false, 'switch unset: no event');
            assert.strictEqual(sent.length, 0);
            assert.strictEqual(receipts.size, 0, 'switch unset: no receipt either');
            assert.strictEqual(kicks(), 0);
            process.env.AI_ACTIVITY_PUBLISH = 'on';
            assert.strictEqual(await emitAiClipActivity({ clip: READY(55), requested: 'public' }, { events, inbox }), true, 'switch on: one event');
            assert.strictEqual(sent.length, 1);
            assert.strictEqual(sent[0].visibility, 'internal');
        } finally {
            if (saved === undefined) delete process.env.AI_ACTIVITY_PUBLISH; else process.env.AI_ACTIVITY_PUBLISH = saved;
        }
    }

    // Publishing off (enqueue resolves null) reports false, does not kick, and gives the receipt back.
    {
        const { events, inbox, receipts, kicks } = rig(async () => null);
        assert.strictEqual(await emitAiClipActivity({ clip: READY(9), requested: 'public' }, { events, inbox, enabled: true }), false);
        assert.strictEqual(kicks(), 0);
        assert.strictEqual(receipts.size, 0);
    }

    // An outbox failure is swallowed: clipping must never break on activity reporting.
    {
        const { events, inbox, receipts } = rig(async () => { throw new Error('outbox down'); });
        assert.strictEqual(await emitAiClipActivity({ clip: READY(9), requested: 'public' }, { events, inbox, enabled: true }), false);
        assert.strictEqual(receipts.size, 0, 'a failed enqueue claims nothing');
    }

    // clip.ready settles an AI clip whose cut was answered `processing`: only a clip in the AI's own log, cut public.
    {
        const log = JSON.stringify([
            { clip_id: 70, visibility: 'public' },
            { clip_id: 71, visibility: 'unlisted' },
            { clip_id: 72, visibility: 'public', dedup: true },
        ]);
        const { sent, events, inbox } = rig();
        const deps = { events, inbox, enabled: true, getState: async () => log };
        assert.strictEqual(await onClipReady(READY(70), deps), true, 'the AI cut it public and Media made it public');
        assert.strictEqual(await onClipReady(READY(70), deps), false, 'a second clip.ready (a trim) never counts it again');
        assert.strictEqual(await onClipReady(READY(71), deps), false, 'the AI kept it unlisted');
        assert.strictEqual(await onClipReady(READY(72), deps), false, 'a duplicate Media handed back');
        assert.strictEqual(await onClipReady(READY(73), deps), false, 'a person\'s clip, not in the log');
        assert.strictEqual(sent.length, 1);
        assert.strictEqual(await onClipReady(READY(70), { ...deps, enabled: false }), false, 'switch off');
        assert.strictEqual(await onClipReady(READY(70), { ...deps, getState: async () => { throw new Error('db down'); } }), false, 'never throws');
    }

    // End to end on the real database: clip.ready deliveries through Live's media outcomes, the receipt in
    // idempotency_receipts, the event in the same transaction (a savepoint of the delivery's).
    {
        const db = require('../server/db/database');
        await db.initDb();
        const outcomes = require('../server/media-proxy/outcomes');
        const streamEvents = require('../server/events/stream-events');
        const realEnqueue = streamEvents.enqueue, realKick = streamEvents.kick;
        const sent = [];
        let publishing = false;
        streamEvents.enqueue = async (e) => { if (!publishing) return null; sent.push(e); return e; };
        streamEvents.kick = () => {};
        const saved = process.env.AI_ACTIVITY_PUBLISH;
        process.env.AI_ACTIVITY_PUBLISH = 'on';
        const A = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
        const evt = () => `evt_${Array.from({ length: 26 }, () => A[crypto.randomInt(32)]).join('')}`;
        const ready = (data) => outcomes.handle({ event: 'clip.ready', data: { app_id: 'live', stream_id: null, ...data }, eventId: evt() });
        try {
            await db.setState('auto_clip_log', JSON.stringify([
                { clip_id: 9101, visibility: 'public' }, { clip_id: 9102, visibility: 'public' }, { clip_id: 9103, visibility: 'public' },
            ]));
            // Events publishing off: the delivery applies, nothing is queued and the clip's receipt is given back.
            assert.strictEqual((await ready(READY(9101))).applied, true);
            assert.strictEqual(sent.length, 0);
            publishing = true;
            // The clip was cut public, but Media made it private (the recording went private after Live's read).
            assert.strictEqual((await ready(READY(9102, { visibility: 'private', audience: 'private', is_public: false }))).applied, true);
            assert.strictEqual(sent.length, 0, 'a private clip is not public activity');
            await ready(READY(9102));
            assert.strictEqual(sent.length, 0, 'settled at its first ready: a later public clip.ready does not count it');
            // Ready and public: one internal event; a later clip.ready of the same clip none.
            await ready(READY(9101));
            await ready(READY(9101));
            assert.strictEqual(sent.length, 1, 'one event per clip');
            assert.strictEqual(sent[0].visibility, 'internal');
            assert.deepStrictEqual(sent[0].subject, { type: 'service', id: 'live' });
            // A processing payload settles nothing.
            await ready({ id: 9103, status: 'processing', visibility: 'public' });
            assert.strictEqual(sent.length, 1);
            const n = await db.get('SELECT count(*)::int AS n FROM idempotency_receipts WHERE consumer = ?', ['live-ai-activity']);
            assert.strictEqual(Number(n.n), 2, 'receipts for the two clips Media confirmed ready');
        } finally {
            streamEvents.enqueue = realEnqueue; streamEvents.kick = realKick;
            if (saved === undefined) delete process.env.AI_ACTIVITY_PUBLISH; else process.env.AI_ACTIVITY_PUBLISH = saved;
            await db.setState('auto_clip_log', '[]').catch(() => {});
        }
    }

    console.log('ai-activity (Live producer): internal service envelope, off-by-default switch, Media-confirmed ready public clips only, once per clip, failure-safe emit');
})().catch((err) => { console.error(err); process.exit(1); });
