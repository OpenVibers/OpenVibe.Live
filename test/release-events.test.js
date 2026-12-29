'use strict';

// Deploys as events (roadmap Wave 3 exit): the deploy notice queues live.release.deployed in the
// same transaction that records the commits as announced, publishes it through Live's outbox (Chat
// folds the rolling card from that event alone — Live keeps no chat table), says nothing on a
// restart without new code, and rolls the announcement back if the event cannot be queued.

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const http = require('http');

const published = [];
const stub = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
        res.setHeader('Content-Type', 'application/json');
        if (req.url === '/oauth/token') return res.end(JSON.stringify({ access_token: 'tok', token_type: 'Bearer', expires_in: 300 }));
        if (req.url === '/api/v1/events' && req.method === 'POST') {
            const parsed = JSON.parse(body);
            const list = parsed.events || [parsed];
            const results = list.map((e) => { published.push(e); return { event_id: e.event_id, seq: published.length, duplicate: false }; });
            return res.end(JSON.stringify(parsed.events ? { results } : results[0]));
        }
        res.statusCode = 404; res.end('{}');
    });
});

(async () => {
    await new Promise((r) => stub.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${stub.address().port}`;
    process.env.OV_NETWORK_INTERNAL_URL = base;

    const contracts = require('openvibe-contracts');
    const db = require('../server/db/database');
    await db.initDb();
    const raw = db.getDb();
    const dn = require('../server/chat/deploy-notice');
    const releaseEvents = require('../server/events/release-events');
    const streamEvents = require('../server/events/stream-events');
    const quiet = { log() {}, warn() {} };
    const outboxRows = async () => (await raw.prepare('SELECT event_id, envelope FROM event_outbox ORDER BY id').all()).map(r => (typeof r.envelope === 'string' ? JSON.parse(r.envelope) : r.envelope)).filter(e => e.event_type === releaseEvents.EVENT_TYPE);

    // The envelope is a valid event-envelope@1.
    // A repository of its own whose head is a real change: this checkout's head may be a library bump, which is not
    // announced (test/deploy-notice-news.test.js).
    const repo = fs.mkdtempSync(path.join(require('os').tmpdir(), 'ov-release-'));
    const g = (...a) => require('child_process').execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { cwd: repo, encoding: 'utf8' }).trim();
    g('init', '-q'); g('commit', '-q', '--allow-empty', '-m', 'A real change (#1)');
    const head = g('rev-parse', 'HEAD');
    assert.match(head, /^[0-9a-f]{40}$/);
    const sample = releaseEvents.envelopeFor({ head, previous: null, commits: [{ hash: head, short: head.slice(0, 7), subject: 'x', date: '2026-09-23T00:00:00Z' }] });
    const full = { ...sample, event_id: 'evt_01JAB2C3D4E5F6G7H8J9K0MNPQ', version: 1, source: 'live', timestamp: new Date().toISOString() };
    contracts.assertValid('events.event-envelope@1', full);
    contracts.assertValid('live.release.deployed@1', full.payload);
    assert.strictEqual(sample.payload.release, head.slice(0, 7));
    assert.throws(() => releaseEvents.envelopeFor({ head: 'nope' }), /full commit sha/);

    // Events off: Chat has no other way to hear about a deploy (its ingress has no deploy endpoint),
    // so nothing is announced or recorded — the next boot tries again.
    let r = await dn.announce({ db, log: quiet, dir: repo });
    assert.strictEqual(r.announced, 0);
    assert.strictEqual(r.event_id, null);
    assert.ok(!await db.getSetting(dn.SETTING), 'not recorded as announced');

    // Events on: a new deploy (the setting points elsewhere) queues and publishes the event.
    const outbox = streamEvents.init({ eventsUrl: base, clientSecret: 's3cret', intervalMs: 50 });
    assert.ok(outbox);
    await db.setSetting(dn.SETTING, '');
    r = await dn.announce({ db, log: quiet, dir: repo });
    assert.ok(r.announced >= 1);
    assert.match(r.event_id, /^evt_[0-9A-HJKMNP-TV-Z]{26}$/);
    let rows = await outboxRows();
    assert.strictEqual(rows.length, 1);
    assert.strictEqual(rows[0].event_id, r.event_id);
    assert.deepStrictEqual(rows[0].subject, { type: 'release', id: head });
    assert.strictEqual(rows[0].payload.commit, head);
    assert.strictEqual(rows[0].payload.service, 'live');
    assert.ok(rows[0].payload.commits.length >= 1 && rows[0].payload.commits[0].hash === head);
    contracts.assertValid('events.event-envelope@1', rows[0]);
    await outbox.flush();
    const sent = published.find(e => e.event_id === r.event_id);
    assert.ok(sent, 'published to Events');
    assert.strictEqual(sent.source, 'live');
    assert.strictEqual(sent.event_type, 'live.release.deployed');

    // A restart with no new code: no notice, no event.
    r = await dn.announce({ db, log: quiet, dir: repo });
    assert.strictEqual(r.announced, 0);
    assert.strictEqual((await outboxRows()).length, 1);

    // The event cannot be queued: nothing is recorded (setting unchanged), so the next boot
    // announces again — never an announcement without its event.
    await db.setSetting(dn.SETTING, '');
    await globalThis.__ovLiveDdl('ALTER TABLE event_outbox ADD CONSTRAINT outbox_boom CHECK (false) NOT VALID');
    r = await dn.announce({ db, log: quiet, dir: repo });
    await globalThis.__ovLiveDdl('ALTER TABLE event_outbox DROP CONSTRAINT outbox_boom');
    assert.strictEqual(r.announced, 0);
    assert.strictEqual(await db.getSetting(dn.SETTING), '');
    assert.strictEqual((await outboxRows()).length, 1);

    // With Events on: Chat learns the deploy from the event alone (C-84).
    r = await dn.announce({ db, log: quiet, dir: repo });
    assert.ok(r.announced >= 1);
    assert.strictEqual(await db.getSetting(dn.SETTING), head);
    rows = await outboxRows();
    assert.strictEqual(rows.length, 2);
    assert.strictEqual(rows[1].event_id, r.event_id);

    // Events publishing off: Chat has no other way to hear about it (its ingress has no deploy endpoint), so
    // the commits stay unannounced and the next boot tries again (review 2026-10-02, PR #12).
    streamEvents._reset();
    process.env.EVENTS_PUBLISH = 'off';
    await db.setSetting(dn.SETTING, '');
    r = await dn.announce({ db, log: quiet, dir: repo });
    delete process.env.EVENTS_PUBLISH;
    assert.strictEqual(r.announced, 0);
    assert.strictEqual(await db.getSetting(dn.SETTING), '', 'not recorded as announced');
    assert.strictEqual((await outboxRows()).length, 2, 'nothing queued while Events is off');

    streamEvents._reset();
    stub.close();
    fs.rmSync(repo, { recursive: true, force: true });
    console.log('release events: live.release.deployed queued with the announcement, published; Chat gets it from the event; without Events it stays unannounced — all checks passed');
    process.exit(0);
})().catch((err) => { console.error(err); process.exit(1); });
