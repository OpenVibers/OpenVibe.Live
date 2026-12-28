'use strict';
// A deleted account leaves OpenVibe.Search: once a streamer's account is erased (network.account.deleted through
// server/auth/account-data.js), the channel that was in Search gets exactly one live.index_document.deleted, from the
// daily refresh or from the 5-minute scan, and never again; the push record that makes this possible stays through
// the erasure. Someone who never streamed gets nothing.
//   node test/search-documents-deleted-account.test.js
const assert = require('assert');
const http = require('http');

process.env.NODE_ENV = 'test';
const quiet = console.log;
console.log = (...a) => { if (!/^\[/.test(String(a[0]))) quiet(...a); };
console.warn = () => {};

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
    const { ids, validate } = require('openvibe-contracts');
    const db = require('../server/db/database');
    await db.initDb();
    const d = db.getDb();
    const ALEX = ids.newId('user'), BEA = ids.newId('user'), CY = ids.newId('user');
    await d.prepare(`INSERT INTO users (id, username, display_name, password_hash, bio) OVERRIDING SYSTEM VALUE VALUES
        (31, 'alex', 'Alex', '$sso$', 'Builds things live.'), (32, 'bea', 'Bea', '$sso$', 'Paints.'), (33, 'cy', 'Cy', '$sso$', '')`).run();
    await d.prepare("INSERT INTO linked_accounts (user_id, service, service_user_id, service_username, subject_id) VALUES (31, 'network', '310', 'alex', ?), (32, 'network', '320', 'bea', ?), (33, 'network', '330', 'cy', ?)").run(ALEX, BEA, CY);
    const streamEvents = require('../server/events/stream-events');
    const outbox = streamEvents.init({ eventsUrl: base, clientSecret: 's3cret', intervalMs: 50 });
    const docs = require('../server/events/search-documents');
    const accountData = require('../server/auth/account-data');
    const confirmations = [];
    const send = async (p, body) => { confirmations.push({ path: p, body }); return { ok: true, status: 200 }; };
    const erase = async (subject) => {
        const ev = { event_id: ids.newId('event'), event_type: 'network.account.deleted', version: 1, source: 'network', actor: { type: 'user', id: subject },
            timestamp: new Date().toISOString(), visibility: 'internal', subject: { type: 'user', id: subject },
            payload: { deletion_id: `del_${ids.ulid()}`, subject, requested_at: new Date(Date.now() - 30 * 86400000).toISOString(), deleted_at: new Date().toISOString() } };
        assert.strictEqual(await accountData.apply(ev, { send }), 'erased');
    };
    const tombstones = (id) => published.filter((e) => e.event_type === 'live.index_document.deleted' && e.subject.id === id);

    for (const uid of [31, 32]) {
        const s = await db.createStream({ user_id: uid, title: `Stream of ${uid}`, category: 'art', protocol: 'webrtc', is_nsfw: 0 });
        await db.endStream(s.lastInsertRowid);
        assert.strictEqual(await docs.publish(uid), 'sent');
    }
    await outbox.flush();

    // The daily refresh: one removal for the erased channel, none on the next day.
    await erase(ALEX);
    assert.strictEqual((await d.prepare('SELECT COUNT(*) AS n FROM streams WHERE user_id = 31').get()).n, 0, 'the streams are erased');
    assert.ok(await d.prepare('SELECT revision FROM search_doc_pushes WHERE user_id = 31').get(), 'the push record stays through the erasure');
    const conf = confirmations[confirmations.length - 1].body;
    assert.ok(validate('network.account-deletion-confirmation@1', conf).valid, JSON.stringify(validate('network.account-deletion-confirmation@1', conf).errors));
    assert.strictEqual(conf.retained.search_doc_pushes, 1, 'the confirmation says the push record was kept');
    await docs.refresh();
    await outbox.flush();
    assert.strictEqual(tombstones('31').length, 1, 'the refresh sends the removal');
    const ev = tombstones('31')[0];
    assert.ok(validate('live.index_document.deleted@1', ev.payload).valid, JSON.stringify(validate('live.index_document.deleted@1', ev.payload).errors));
    assert.deepStrictEqual(ev.payload, { type: 'channel', id: '31', revision: 2 }, 'one revision past the last document');
    await docs.refresh();
    assert.strictEqual(await docs.publish(31), 'unchanged');
    await outbox.flush();
    assert.strictEqual(tombstones('31').length, 1, 'sent once');
    assert.ok(!published.some((e) => e.event_type === 'live.index_document.upserted' && e.subject.id === '31' && e.subject.revision > 1), 'no document after the erasure');

    // The 5-minute scan finds the erased account too, and the refresh after it sends nothing more.
    await d.prepare("UPDATE users SET updated_at = '2000-01-01 00:00:00' WHERE id = 32").run();   // only the erasure puts it in the scan's window
    await erase(BEA);
    await docs.scan({ now: Date.now() + 1000 });
    await outbox.flush();
    assert.strictEqual(tombstones('32').length, 1, 'the scan sends the removal: the erasure counts as an account change');
    await docs.refresh();
    await outbox.flush();
    assert.strictEqual(tombstones('32').length, 1, 'and only once');

    // Someone who never streamed: nothing to remove.
    await erase(CY);
    await docs.refresh();
    await outbox.flush();
    assert.strictEqual(tombstones('33').length, 0);
    assert.strictEqual(await docs.publish(33), 'unchanged');

    outbox.stop && outbox.stop();
    stub.close();
    quiet('search documents, deleted account: all checks passed');
    process.exit(0);
})().catch((err) => { console.error(err); process.exit(1); });
