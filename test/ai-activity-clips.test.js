'use strict';
/**
 * Live's ai.activity@1 producer for AI clips (plan-ai-activity-1217): one newly created public AI clip emits one
 * counts-only event (kind ai_clip, site live, minute-rounded UTC at, counts { actions: 1 }, actor null) through Live's
 * transactional outbox. Unlisted/private clips, Media duplicates of a person's clip and Events-off emit nothing; the
 * payload never carries a clip id, title, description, words or person.
 *   node test/ai-activity-clips.test.js
 */
const assert = require('assert');
const fs = require('fs');
const http = require('http');
const path = require('path');

process.env.NODE_ENV = 'test';
delete process.env.AI_SERVICE;
console.warn = () => {};

(async () => {
    const stub = http.createServer((req, res) => {
        let body = '';
        req.on('data', (c) => { body += c; });
        req.on('end', () => {
            res.setHeader('Content-Type', 'application/json');
            if (req.url === '/oauth/token') return res.end(JSON.stringify({ access_token: 'tok', token_type: 'Bearer', expires_in: 300 }));
            if (req.url === '/api/v1/events' && req.method === 'POST') {
                const parsed = JSON.parse(body);
                return res.end(JSON.stringify({ results: (parsed.events || [parsed]).map((e) => ({ event_id: e.event_id, seq: 1, duplicate: false })) }));
            }
            res.statusCode = 404; res.end('{}');
        });
    });
    await new Promise((r) => stub.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${stub.address().port}`;
    process.env.OV_NETWORK_INTERNAL_URL = base;

    const contracts = require('openvibe-contracts');
    const db = require('../server/db/database');
    await db.initDb();
    const raw = db.getDb();
    const streamEvents = require('../server/events/stream-events');
    const aiActivity = require('../server/ai/ai-activity');

    // Eligibility and the contract-exact payload.
    assert.strictEqual(aiActivity.eligible({ visibility: 'public', deduplicated: false }), true);
    for (const bad of [{ visibility: 'unlisted' }, { visibility: 'private' }, { visibility: 'public', deduplicated: true }, {}]) {
        assert.strictEqual(aiActivity.eligible(bad), false, JSON.stringify(bad));
    }
    const fixed = Date.UTC(2026, 11, 19, 11, 17, 59, 999);
    const sample = aiActivity.envelopeFor({ clipId: 42, now: fixed });
    assert.deepStrictEqual(sample.payload, { kind: 'ai_clip', site: 'live', at: '2026-12-19T11:17:00.000Z', counts: { actions: 1 }, actor: null });
    assert.deepStrictEqual(contracts.validate('ai.activity@1', sample.payload), { valid: true, errors: [] });
    assert.deepStrictEqual([sample.event_type, sample.visibility, sample.priority, sample.actor, sample.subject],
        ['ai.activity', 'internal', 'low', { type: 'service', id: 'live' }, { type: 'clip', id: '42' }]);
    assert.throws(() => aiActivity.envelopeFor({ clipId: '' }), /clipId/);

    const activityRows = async () => (await raw.prepare('SELECT envelope FROM event_outbox ORDER BY id').all())
        .map((r) => (typeof r.envelope === 'string' ? JSON.parse(r.envelope) : r.envelope))
        .filter((e) => e.event_type === 'ai.activity');

    // Events off: no outbox, no event, and the clip path can still proceed.
    streamEvents._reset();
    assert.strictEqual(await aiActivity.recordPublicClip({ visibility: 'public', clipId: 99 }), null);
    assert.strictEqual((await activityRows()).length, 0);

    const outbox = streamEvents.init({ eventsUrl: base, clientSecret: 's3cret', intervalMs: 50 });
    assert.ok(outbox);
    for (const args of [
        { visibility: 'unlisted', clipId: 1 }, { visibility: 'private', clipId: 2 },
        { visibility: 'public', clipId: 3, deduplicated: true }, { visibility: 'public', clipId: '' },
    ]) assert.strictEqual(await aiActivity.recordPublicClip(args), null, JSON.stringify(args));
    assert.strictEqual((await activityRows()).length, 0, 'ineligible clips never enter the outbox');

    // A public newly created AI clip queues a valid counts-only envelope in the outbox.
    const stored = await aiActivity.recordPublicClip({ visibility: 'public', clipId: 501, now: fixed });
    assert.ok(stored && stored.event_id);
    const rows = await activityRows();
    assert.strictEqual(rows.length, 1);
    const ev = rows[0];
    assert.strictEqual(ev.event_type, 'ai.activity');
    assert.strictEqual(ev.source, 'live');
    assert.deepStrictEqual(ev.payload, { kind: 'ai_clip', site: 'live', at: '2026-12-19T11:17:00.000Z', counts: { actions: 1 }, actor: null });
    contracts.assertValid('events.event-envelope@1', ev);
    contracts.assertValid('ai.activity@1', ev.payload);
    assert.ok(!JSON.stringify(ev.payload).includes('501'), 'no clip id in the payload');
    assert.deepStrictEqual(Object.keys(ev.payload).sort(), ['actor', 'at', 'counts', 'kind', 'site']);

    // Real clip cutters: a public VOD AI clip emits one event; an unlisted clip and a Media duplicate emit none.
    const media = require('../server/media-client');
    const registry = require('../server/ai/moment-registry');
    const aiService = require('../server/ai/ai-service');
    const autoClip = require('../server/ai/auto-clip-job');
    const logs = console.log;
    console.log = () => {};
    try {
        media.getVod = async () => ({ id: 1, visibility: 'public' });
        let nextId = 7000;
        const created = [];
        media.createClip = async (body) => { const id = ++nextId; created.push({ body, id }); return { id }; };
        aiService.structured = async (name) => name === 'live.moments.verify'
            ? { verdict: 'supported', unsupported: [], why: 'it happens' } : null;
        await db.setState('auto_clip_log', '[]');
        await registry._clear();
        const vod = (id) => ({ vod_id: id, id, user_id: 3, stream_id: id, visibility: 'public', duration: 3600 });
        const reacted = { picked_by: 'ai', spike: { peak: 22, avg: 1.5 }, chatters: 7, sounds: [], speechWords: 25 };

        const pub = await autoClip.clipVodMoment({ vod: vod(601), offset: 300, title: 'The room lost it', desc: 'The streamer trips over the cable mid-sentence', evidence: reacted });
        assert.ok(pub && pub.id);
        assert.strictEqual(created.at(-1).body.visibility, 'public');
        let after = await activityRows();
        assert.strictEqual(after.length, 2, 'the public AI clip emitted one activity event');
        assert.strictEqual(after[1].subject.id, String(pub.id));
        contracts.assertValid('ai.activity@1', after[1].payload);
        assert.ok(!JSON.stringify(after[1].payload).includes('room lost') && !JSON.stringify(after[1].payload).includes('cable'), 'no title/description in the payload');

        const quiet = await autoClip.clipVodMoment({ vod: vod(602), offset: 300, title: 'A laugh', desc: 'A dog barks and the streamer laughs at the window', evidence: { picked_by: 'ai', spike: { peak: 0, avg: 0 }, chatters: null, sounds: [{ label: 'Laughter', confidence: 0.8 }], speechWords: 30 } });
        assert.ok(quiet && quiet.id);
        assert.strictEqual(created.at(-1).body.visibility, 'unlisted');
        assert.strictEqual((await activityRows()).length, 2, 'an unlisted AI clip emits no public activity');

        media.createClip = async (body) => { created.push({ body, id: 8001 }); return { id: 8001, deduplicated: true }; };
        const dup = await autoClip.clipVodMoment({ vod: vod(603), offset: 300, title: 'Duplicate', desc: 'The streamer trips again', evidence: reacted });
        assert.ok(dup && dup.deduplicated);
        assert.strictEqual((await activityRows()).length, 2, 'a duplicate of a person clip is not an AI activity event');

        const source = fs.readFileSync(path.join(__dirname, '..', 'server', 'ai', 'auto-clip-job.js'), 'utf8');
        assert.strictEqual((source.match(/aiActivity\.recordPublicClip\(\{ visibility, clipId: clip\.id, deduplicated: !!clip\.deduplicated \}\)/g) || []).length, 2,
            'both the live and VOD cutters emit through the shared verified helper');
    } finally {
        console.log = logs;
    }

    await outbox.flush();
    streamEvents._reset();
    await new Promise((r) => stub.close(r));
    console.log('ai activity clips: public AI clips emit one counts-only ai.activity event; unlisted/private/duplicates/Events-off emit none — all checks passed');
    process.exit(0);
})().catch((err) => { console.error(err); process.exit(1); });
