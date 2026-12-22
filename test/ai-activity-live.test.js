'use strict';
// AI at work (plan-ai-activity-1217 step 3, Live producer): when the AI cuts a clip of a public
// stream, Live queues one INTERNAL ai.activity event (kind ai_clip) for Network's rollups. Raw
// ai.activity is never public (pinned contract): visibility internal, actor and subject are the
// service itself (never the clip), and a fresh random trace_id per event. Deduplicated clips are
// somebody else's work and unlisted clips are not public activity: neither emits. The payload actor
// is always null and the envelope carries no titles, descriptions, stream or clip ids. Publishing
// stays off unless AI_ACTIVITY_PUBLISH=on. A failing outbox never breaks clipping.
//   node --import ./test/helpers/pg-preload.mjs test/ai-activity-live.test.js
const assert = require('assert');
const { EVENT_TYPE, minuteFloor, activityEnabled, envelopeFor, emitAiClipActivity } = require('../server/ai/ai-activity');

(async () => {
    assert.strictEqual(EVENT_TYPE, 'ai.activity');
    assert.strictEqual(minuteFloor('2026-12-19T21:04:37.891Z'), '2026-12-19T21:04:00Z', 'timestamps round down to the minute');

    const env = envelopeFor({ clipId: 1203, at: '2026-12-19T21:04:37Z' });
    assert.match(env.trace_id, /^[0-9a-f]{32}$/, 'a fresh random trace_id, unlinkable to sibling events');
    const { trace_id: _trace, ...rest } = env;
    assert.deepStrictEqual(rest, {
        event_type: 'ai.activity',
        actor: { type: 'service', id: 'live' },
        subject: { type: 'service', id: 'live' },
        visibility: 'internal',
        priority: 'low',
        payload: { kind: 'ai_clip', site: 'live', at: '2026-12-19T21:04:00Z', counts: { actions: 1 }, actor: null },
    }, 'raw ai.activity is internal and names the service, never the clip');
    assert.ok(!JSON.stringify(env).includes('1203'), 'the clip id never leaves Live');
    assert.notStrictEqual(envelopeFor({ clipId: 1203 }).trace_id, envelopeFor({ clipId: 1203 }).trace_id, 'each event gets its own trace_id');
    assert.strictEqual(envelopeFor({ clipId: 'abc' }), null);
    assert.strictEqual(envelopeFor({}), null);

    const rig = (enqueueImpl) => {
        const sent = [];
        let kicks = 0;
        const events = {
            enqueue: enqueueImpl || (async (e) => { sent.push(e); return e; }),
            kick: () => { kicks++; },
        };
        return { sent, events, tx: async (fn) => fn(), kicks: () => kicks };
    };

    // A public, freshly cut AI clip emits exactly once, inside a transaction, then kicks.
    {
        const { sent, events, tx, kicks } = rig();
        const ok = await emitAiClipActivity({ clip: { id: 55 }, visibility: 'public', at: '2026-12-19T21:04:37Z' }, { events, tx, enabled: true });
        assert.strictEqual(ok, true);
        assert.strictEqual(sent.length, 1);
        assert.deepStrictEqual(sent[0].payload, { kind: 'ai_clip', site: 'live', at: '2026-12-19T21:04:00Z', counts: { actions: 1 }, actor: null });
        assert.strictEqual(kicks(), 1);
    }

    // Never public work, never an event: deduplicated, unlisted, private, missing, bad id.
    for (const [label, args] of [
        ['deduplicated clip', { clip: { id: 55, deduplicated: true }, visibility: 'public' }],
        ['unlisted clip', { clip: { id: 55 }, visibility: 'unlisted' }],
        ['private clip', { clip: { id: 55 }, visibility: 'private' }],
        ['no clip', { clip: null, visibility: 'public' }],
        ['non-numeric clip id', { clip: { id: 'x1' }, visibility: 'public' }],
    ]) {
        const { sent, events, tx } = rig();
        assert.strictEqual(await emitAiClipActivity(args, { events, tx, enabled: true }), false, label);
        assert.strictEqual(sent.length, 0, label);
    }

    // AI_ACTIVITY_PUBLISH is off by default: nothing is queued until it is switched on.
    {
        const saved = process.env.AI_ACTIVITY_PUBLISH;
        try {
            delete process.env.AI_ACTIVITY_PUBLISH;
            assert.strictEqual(activityEnabled(), false, 'off by default');
            assert.strictEqual(activityEnabled({ AI_ACTIVITY_PUBLISH: 'true' }), false, 'only the exact value on switches it on');
            assert.strictEqual(activityEnabled({ AI_ACTIVITY_PUBLISH: 'on' }), true);
            const { sent, events, tx, kicks } = rig();
            assert.strictEqual(await emitAiClipActivity({ clip: { id: 55 }, visibility: 'public' }, { events, tx }), false, 'switch unset: no event');
            assert.strictEqual(sent.length, 0);
            assert.strictEqual(kicks(), 0);
            process.env.AI_ACTIVITY_PUBLISH = 'on';
            assert.strictEqual(await emitAiClipActivity({ clip: { id: 55 }, visibility: 'public' }, { events, tx }), true, 'switch on: one event');
            assert.strictEqual(sent.length, 1);
            assert.strictEqual(sent[0].visibility, 'internal');
        } finally {
            if (saved === undefined) delete process.env.AI_ACTIVITY_PUBLISH; else process.env.AI_ACTIVITY_PUBLISH = saved;
        }
    }

    // Publishing off (enqueue resolves null) reports false and does not kick.
    {
        const { events, tx, kicks } = rig(async () => null);
        assert.strictEqual(await emitAiClipActivity({ clip: { id: 9 }, visibility: 'public' }, { events, tx, enabled: true }), false);
        assert.strictEqual(kicks(), 0);
    }

    // An outbox failure is swallowed: clipping must never break on activity reporting.
    {
        const { events, tx } = rig(async () => { throw new Error('outbox down'); });
        assert.strictEqual(await emitAiClipActivity({ clip: { id: 9 }, visibility: 'public' }, { events, tx, enabled: true }), false);
    }

    console.log('ai-activity (Live producer): internal service envelope, off-by-default switch, public-only gating, dedup/unlisted silence, failure-safe emit');
})().catch((err) => { console.error(err); process.exit(1); });
