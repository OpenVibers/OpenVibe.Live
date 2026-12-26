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
// A clip.ready applied before the AI's log entry (review of 9f07cc27: the cut answered processing, its ready word
// came first and was spent) is caught by reading the clip from Media again once the log names it.
//   node --import ./test/helpers/pg-preload.mjs test/ai-activity-live.test.js
const assert = require('assert');
const crypto = require('crypto');
const { EVENT_TYPE, minuteFloor, activityEnabled, envelopeFor, emitAiClipActivity, settleAiCut, onClipReady } = require('../server/ai/ai-activity');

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

    // settleAiCut (the cut path, after the log write): a cut answered `processing` reads the clip from Media again.
    {
        const reads = [];
        const { sent, events, inbox, receipts } = rig();
        const deps = (answer) => ({ events, inbox, enabled: true, getClip: async (id) => { reads.push(id); if (answer instanceof Error) throw answer; return answer; } });
        assert.strictEqual(await settleAiCut({ clip: READY(80), requested: 'public' }, deps(null)), true, 'ready at once: settled on the answer');
        assert.deepStrictEqual(reads, [], 'no second read for a clip ready at once');
        assert.strictEqual(await settleAiCut({ clip: { id: 81, status: 'processing' }, requested: 'public' }, deps(READY(81))), true, 'its clip.ready came first: Media says ready now');
        assert.deepStrictEqual(reads, [81]);
        assert.strictEqual(await settleAiCut({ clip: { id: 81, status: 'processing' }, requested: 'public' }, deps(READY(81))), false, 'still once per clip');
        assert.strictEqual(await settleAiCut({ clip: { id: 82, status: 'processing' }, requested: 'public' }, deps({ id: 82, status: 'processing' })), false, 'still processing: clip.ready will settle it');
        assert.ok(!receipts.has('live-ai-activity|clip:82'), 'and no receipt is claimed for it');
        assert.strictEqual(await settleAiCut({ clip: { id: 83, status: 'processing' }, requested: 'public' }, deps(READY(83, { visibility: 'private', audience: 'private', is_public: false }))), false, 'Media made it private');
        assert.strictEqual(await settleAiCut({ clip: { id: 84, status: 'processing' }, requested: 'public' }, deps(READY(99))), false, 'an answer about another clip');
        assert.strictEqual(await settleAiCut({ clip: { id: 85, status: 'processing' }, requested: 'public' }, deps(new Error('media down'))), false, 'a failed read never throws');
        reads.length = 0;
        assert.strictEqual(await settleAiCut({ clip: { id: 86, status: 'processing' }, requested: 'unlisted' }, deps(READY(86))), false, 'asked unlisted');
        assert.strictEqual(await settleAiCut({ clip: { id: 87, status: 'processing', deduplicated: true }, requested: 'public' }, deps(READY(87))), false, 'someone else\'s cut');
        assert.strictEqual(await settleAiCut({ clip: { id: 88, status: 'processing' }, requested: 'public' }, { ...deps(READY(88)), enabled: false }), false, 'switch off');
        assert.deepStrictEqual(reads, [], 'no Media read when nothing could come of it');
        assert.strictEqual(sent.length, 2);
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

    // ai-activity-live::ready-before-cut-log (review of 9f07cc27): the clip's clip.ready is applied while the cut request
    // is still out, before the AI's log names the clip, and the cut answers `processing`. One event, not none.
    {
        const db = require('../server/db/database');
        const outcomes = require('../server/media-proxy/outcomes');
        const streamEvents = require('../server/events/stream-events');
        const media = require('../server/media-client');
        const aiService = require('../server/ai/ai-service');
        const ai = require('../server/ai/ai-analysis');
        const registry = require('../server/ai/moment-registry');
        const autoClip = require('../server/ai/auto-clip-job');
        const real = { enqueue: streamEvents.enqueue, kick: streamEvents.kick, createClip: media.createClip, getClip: media.getClip, getVod: media.getVod, listClips: media.listClips, structured: aiService.structured, budget: ai.bulkWithinBudget, log: console.log };
        const sent = [];
        streamEvents.enqueue = async (e) => { sent.push(e); return e; };
        streamEvents.kick = () => {};
        const saved = process.env.AI_ACTIVITY_PUBLISH;
        process.env.AI_ACTIVITY_PUBLISH = 'on';
        const A = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
        const evt = () => `evt_${Array.from({ length: 26 }, () => A[crypto.randomInt(32)]).join('')}`;
        const ready = (data) => outcomes.handle({ event: 'clip.ready', data: { app_id: 'live', stream_id: null, ...data }, eventId: evt() });
        media.getVod = async () => ({ visibility: 'public' });
        media.listClips = async () => ({ clips: [] });
        aiService.structured = async (name) => (name === 'live.moments.verify' ? { verdict: 'supported', unsupported: [], why: 'it happens' } : null);
        ai.bulkWithinBudget = async () => true;
        console.log = () => {};
        let mediaSays = null;
        media.getClip = async (id) => mediaSays(id);
        const cut = (vodId, title, desc) => autoClip.clipVodMoment({
            vod: { vod_id: vodId, id: vodId, user_id: 3, stream_id: vodId, visibility: 'public' }, offset: 300, title, desc,
            evidence: { picked_by: 'ai', spike: { peak: 22, avg: 1.5 }, chatters: 7, sounds: [], speechWords: 25 },
        });
        try {
            await db.setState('auto_clip_log', '[]');
            await registry._clear();
            // Media's clip.ready lands first; then the cut answers processing.
            media.createClip = async (body) => {
                assert.strictEqual(body.visibility, 'public');
                assert.strictEqual((await ready(READY(9201))).applied, true);
                assert.strictEqual(sent.length, 0, 'the early clip.ready finds no AI cut yet');
                return { id: 9201, status: 'processing', job_id: 1 };
            };
            mediaSays = (id) => READY(id);
            assert.ok(await cut(601, 'The room lost it', 'The streamer trips over the cable mid-sentence'), 'the clip was cut');
            assert.strictEqual(sent.length, 1, 'ready before the cut log: one event, not zero');
            assert.strictEqual(sent[0].visibility, 'internal');
            await ready(READY(9201));
            assert.strictEqual(sent.length, 1, 'a later clip.ready never counts it again');
            // The usual order: the cut answers processing, Media still says processing, clip.ready comes after the log.
            media.createClip = async () => ({ id: 9202, status: 'processing', job_id: 2 });
            mediaSays = (id) => ({ id, status: 'processing', visibility: 'public' });
            assert.ok(await cut(602, 'A cat on the keyboard', 'A grey cat walks across the keyboard and types gibberish into chat'), 'the second clip was cut');
            assert.strictEqual(sent.length, 1, 'nothing until Media says ready');
            await ready(READY(9202));
            assert.strictEqual(sent.length, 2, 'clip.ready after the log settles it');
            await ready(READY(9202));
            assert.strictEqual(sent.length, 2, 'once');
        } finally {
            Object.assign(streamEvents, { enqueue: real.enqueue, kick: real.kick });
            Object.assign(media, { createClip: real.createClip, getClip: real.getClip, getVod: real.getVod, listClips: real.listClips });
            aiService.structured = real.structured; ai.bulkWithinBudget = real.budget; console.log = real.log;
            if (saved === undefined) delete process.env.AI_ACTIVITY_PUBLISH; else process.env.AI_ACTIVITY_PUBLISH = saved;
            await db.setState('auto_clip_log', '[]').catch(() => {});
            await registry._clear().catch(() => {});
        }
    }

    console.log('ai-activity (Live producer): internal service envelope, off-by-default switch, Media-confirmed ready public clips only, once per clip, also when clip.ready beats the cut log, failure-safe emit');
})().catch((err) => { console.error(err); process.exit(1); });
