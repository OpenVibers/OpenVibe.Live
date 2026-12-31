'use strict';
// Account export and deletion → Live (roadmap WS-B task 7, ADR-033): through POST /internal/network-events (signed),
// network.account.export_requested sends Live's part to Network (the profile and the person's rows per table, no
// stream keys or token hashes; for someone with no Live account only the rows that name their subject, or an empty part), and network.account.deleted erases the
// person's rows (follows and channel points both ways, streams with what is inside them, managed streams, tokens),
// keeps money rows pointing at a tombstone (the donation message cleared), keeps shared rows without them, releases
// the username, and confirms with counts. (The chat tables are OpenVibe.Chat's and erased by its own eraser.)
// A redelivery sends nothing twice;
// a failed confirmation is retried without erasing again. The subscription asks for both topics.
//   node test/account-data.test.js
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const http = require('http');

process.env.NODE_ENV = 'test';
process.env.LIVE_EVENTS_SECRET = 's'.repeat(40);
const quiet = console.log;
console.log = (...a) => { if (!/^\[/.test(String(a[0]))) quiet(...a); };
console.warn = () => {};

const express = require('express');
const { ids, validate } = require('openvibe-contracts');
const { signDeliveryHeaders } = require('openvibe-sdk/events');
const { uncovered } = require('openvibe-sdk/account-data');
const db = require('../server/db/database');

const DANA = ids.newId('user'), DANA_OLD = ids.newId('user'), XENA = ids.newId('user'), NOBODY = ids.newId('user');
const columnsOf = async (d, t) => (await d.prepare('SELECT column_name AS c FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = ?').all(t)).map((r) => r.c);

const envelope = (type, payload) => {
    assert.ok(validate(`${type}@1`, payload).valid, JSON.stringify(validate(`${type}@1`, payload).errors));
    return { event_id: ids.newId('event'), event_type: type, version: 1, source: 'network', actor: { type: 'user', id: payload.subject },
        timestamp: new Date().toISOString(), visibility: 'internal', subject: { type: 'user', id: payload.subject }, payload };
};
const ulid = () => ids.ulid();

(async () => {
    await db.initDb();
    const networkEvents = require('../server/auth/network-events');
    const accountData = require('../server/auth/account-data');
    const { NETWORK_TOPICS } = require('../scripts/subscribe-media-events');
    const d = db.getDb();
    await d.prepare(`INSERT INTO users (id, username, email, password_hash, bio) OVERRIDING SYSTEM VALUE VALUES (20, 'dana', 'dana@example.com', '$sso$', 'hi'), (21, 'xena', NULL, '$sso$', ''), (22, 'yuri', NULL, '$sso$', '')`).run();
    await d.prepare("INSERT INTO linked_accounts (user_id, service, service_user_id, service_username, subject_id) VALUES (20, 'network', '200', 'dana', ?), (21, 'network', '201', 'xena', ?)").run(DANA, XENA);
    await d.prepare('INSERT INTO follows (follower_id, streamer_id) VALUES (20, 21), (22, 20), (22, 21)').run();
    await d.prepare('INSERT INTO channel_points (user_id, streamer_id, balance) VALUES (20, 21, 30), (22, 20, 7), (22, 21, 5)').run();
    await d.prepare("INSERT INTO streams (id, user_id, title) OVERRIDING SYSTEM VALUE VALUES (1, 20, 'dana live'), (2, 21, 'xena live')").run();
    await d.prepare("INSERT INTO managed_streams (user_id, stream_key) VALUES (20, 'sk_live_secret_dana')").run();
    await d.prepare("INSERT INTO api_tokens (user_id, token_hash) VALUES (20, 'hash-secret-dana')").run();
    await d.prepare("INSERT INTO coin_transactions (user_id, stream_id, amount, type) VALUES (20, 2, 5, 'watch'), (20, 2, 3, 'chat_bonus'), (22, 1, 2, 'watch')").run();
    // Schedule reminders name the follower by Network subject only: Dana's under her current and her older subject, and Xena's.
    await d.prepare("INSERT INTO linked_accounts (user_id, service, service_user_id, service_username, subject_id) VALUES (20, 'network', '199', 'dana', ?)").run(DANA_OLD);
    await d.prepare("INSERT INTO agent_stream_schedules (id, user_id, title, task, starts_at) VALUES ('scd_toy1', 21, 'toy one', '{}', now() + interval '1 hour'), ('scd_toy2', 21, 'toy two', '{}', now() + interval '2 hours')").run();
    await d.prepare("INSERT INTO agent_schedule_reminders (schedule_id, subject_id) VALUES ('scd_toy1', ?), ('scd_toy2', ?), ('scd_toy1', ?)").run(DANA, DANA_OLD, XENA);
    // Dana moderates: a stream ban of yuri and of a guest (both with the address from their connection), an approved
    // address on her channel. Xena once banned dana herself.
    await d.prepare("INSERT INTO bans (stream_id, user_id, ip_address, reason, banned_by) VALUES (1, 22, '203.0.113.7', 'spam', 20), (2, 20, '198.51.100.20', 'rude', 21)").run();
    await d.prepare("INSERT INTO bans (stream_id, ip_address, anon_id, reason, banned_by) VALUES (1, '203.0.113.8', 'anon-guest-9', 'flood', 20)").run();
    const danaChannel = (await d.prepare('INSERT INTO channels (user_id) VALUES (20) RETURNING id').get()).id;
    await d.prepare("INSERT INTO approved_ips (channel_id, ip_address, approved_by, source) VALUES (?, '192.0.2.5', 20, 'manual')").run(danaChannel);
    // Rows that name dana by her Network subject, not her user id: her reminder on xena's agent stream schedule (beside
    // another follower's), and the projection of her Network profile.
    const OTHER = ids.newId('user');
    await d.prepare("INSERT INTO agent_stream_schedules (id, user_id, title, task, starts_at) VALUES ('scd_xena', 21, 'xena agent', '{}', now() + interval '1 day')").run();
    await d.prepare('INSERT INTO agent_schedule_reminders (schedule_id, subject_id) VALUES (?, ?), (?, ?)').run('scd_xena', DANA, 'scd_xena', OTHER);
    await d.prepare("INSERT INTO subject_projection (subject_id, revision, username, role) VALUES (?, 1, 'dana', 'user')").run(DANA);

    const app = express();
    app.use(express.json({ verify: (req, res, buf) => { req.rawBody = buf; } }));
    app.post('/internal/network-events', networkEvents.handler);
    const server = http.createServer(app);
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const url = `http://127.0.0.1:${server.address().port}/internal/network-events`;
    const deliver = async (ev) => { const raw = JSON.stringify({ event: ev, seq: 1 }); return (await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', ...signDeliveryHeaders(raw, process.env.LIVE_EVENTS_SECRET) }, body: raw })).status; };
    const sent = [];
    let failNext = false;
    const send = async (p, body) => { if (failNext) { failNext = false; return { ok: false, status: 503 }; } sent.push({ path: p, body }); return { ok: true, status: 200 }; };
    const n = async (sql, ...a) => (await d.prepare(sql).get(...a)).n;
    try {
        assert.ok(NETWORK_TOPICS.includes('network.account.export_requested') && NETWORK_TOPICS.includes('network.account.deleted'), 'the subscription asks for both');
        const cols = await accountData.personColumns(d);
        {
            // Covered column by column, as export and erase handle them: never a bare table name. openvibe-sdk 0.252+
            // checks every person column (subject_id too), wants each table Live's own code handles named with the
            // owner columns it goes by ({ table, handles }), and takes the 'table.column' exemptions as they are.
            const cov = await accountData.coverage(d);
            assert.deepStrictEqual(cov.taskKeyed, [], 'no bare task-keyed names');
            for (const e of cov.tables) {
                assert.deepStrictEqual(Object.keys(e).sort(), ['handles', 'table'], `${JSON.stringify(e)}: { table, handles }`);
                assert.ok(Array.isArray(e.handles) && e.handles.length, `${e.table}: handles names its owner columns`);
            }
            assert.strictEqual(new Set(cov.tables.map((e) => e.table)).size, cov.tables.length, 'one entry per table');
            for (const [k, why] of Object.entries(cov.exempt)) assert.ok(typeof why === 'string' && why.trim().length > 15, `${k}: an exemption says why`);
            assert.match(cov.exempt.search_doc_pushes || '', /OpenVibe\.Search/, 'the Search push record is kept for its removal, not as a ledger');
            const missing = await uncovered(d, cov);
            assert.deepStrictEqual(missing, [], `a table with a person column is neither covered nor exempted: ${missing.join(', ')}`);
            // Direct (a foreign key), two roles on one table, and subject_id each count as their own column.
            const has = (t, c) => cov.tables.some((e) => e.table === t && e.handles.includes(c));
            assert.ok(has('streams', 'user_id') && has('follows', 'follower_id') && has('follows', 'streamer_id'), 'direct and two-role');
            assert.ok(has('agent_schedule_reminders', 'subject_id'), 'a subject_id table is covered by its column');
            // Controls: the reminder entry forgotten, a role left out or a misnamed owner column is reported, a column
            // exemption is needed, and a non-person table is never reported.
            const drop = (t, c) => ({ ...cov, tables: cov.tables.map((e) => (e.table === t ? { ...e, handles: e.handles.filter((h) => h !== c) } : e)).filter((e) => e.handles.length) });
            assert.deepStrictEqual(await uncovered(d, drop('agent_schedule_reminders', 'subject_id')), ['agent_schedule_reminders'], 'a forgotten subject_id table is reported');
            assert.deepStrictEqual(await uncovered(d, drop('follows', 'streamer_id')), [], 'streamer_id is no guarded name, so its entry is what covers it');
            assert.deepStrictEqual(await uncovered(d, drop('channel_points', 'user_id')), ['channel_points'], 'one role out of two is reported');
            const misnamed = { ...cov, tables: cov.tables.map((e) => (e.table === 'streams' ? { ...e, handles: [...e.handles, 'owner_user'] } : e)) };
            assert.deepStrictEqual(await uncovered(d, misnamed), ['streams'], 'an owner column the table lacks');
            const noColumns = { ...cov.exempt };
            for (const k of Object.keys(noColumns)) if (k.includes('.')) delete noColumns[k];
            assert.deepStrictEqual(await uncovered(d, { ...cov, exempt: noColumns }), ['linked_accounts', 'robotstreamer_integrations'], 'each column exemption is needed');
            const bare = await uncovered(d, { tables: [], exempt: {} });
            assert.ok(bare.includes('streams') && (await columnsOf(d, 'app_state')).length && !bare.includes('app_state'), 'a table without a person column is never reported');
        }
        for (const t of accountData.FROZEN) assert.ok(!cols.has(t), `${t} is never touched`);
        const existing = new Set((await d.prepare("SELECT table_name AS name FROM information_schema.tables WHERE table_schema = current_schema()").all()).map((r) => r.name));
        for (const t of cols.keys()) assert.ok(existing.has(t), `account export/deletion references missing table ${t}`);
        assert.ok(!existing.has('emotes'), 'Live has dropped its emotes table');
        assert.ok(!fs.readFileSync(path.join(__dirname, '..', 'server', 'auth', 'account-data.js'), 'utf8').match(/CHAT_TABLES\s*=\s*new Set\([^)]*['"]emotes['"]/s),
            'account deletion must not list the dropped emotes table');

        // ── Export ──
        const exp = envelope('network.account.export_requested', { export_id: `exp_${ulid()}`, subject: DANA, requested_at: new Date().toISOString(), deadline: new Date(Date.now() + 1800000).toISOString() });
        assert.strictEqual(await accountData.apply(exp, { send }), 'exported');
        assert.strictEqual(sent.length, 1);
        assert.strictEqual(sent[0].path, `/internal/account-exports/${exp.payload.export_id}/parts`);
        const part = sent[0].body;
        assert.ok(validate('network.account-export-part@1', part).valid, JSON.stringify(validate('network.account-export-part@1', part).errors));
        const byName = Object.fromEntries(part.files.map((f) => [f.name, f.content]));
        const exportTables = new Set((await d.prepare("SELECT table_name AS name FROM information_schema.tables WHERE table_schema = current_schema()").all()).map((r) => r.name));
        for (const name of Object.keys(byName)) if (name !== 'profile.json' && name !== 'other.json') {
            assert.ok(exportTables.has(name.replace(/\.json$/, '')), `account export references missing table ${name}`);
        }
        assert.strictEqual(byName['profile.json'].username, 'dana');
        assert.deepStrictEqual(byName['follows.json'].map((f) => [f.follower_id, f.streamer_id]).sort(), [[20, 21], [22, 20]]);
        assert.ok(byName['coin_transactions.json'], 'points history is theirs to see (money history is OpenVibe.Billing\'s)');
        // Her schedule reminders under both her subjects, only the approved fields, and nobody else's (Xena's, the other follower's).
        assert.deepStrictEqual(byName['agent_schedule_reminders.json'].map((r) => Object.keys(r).sort()), [['created_at', 'schedule_id'], ['created_at', 'schedule_id'], ['created_at', 'schedule_id']]);
        assert.deepStrictEqual(byName['agent_schedule_reminders.json'].map((r) => r.schedule_id), ['scd_toy1', 'scd_toy2', 'scd_xena']);
        assert.ok(!JSON.stringify(part).includes(XENA) && !JSON.stringify(part).includes(OTHER), 'no one else\'s subject');
        const text = JSON.stringify(part);
        for (const secret of ['sk_live_secret_dana', 'hash-secret-dana', '$sso$']) assert.ok(!text.includes(secret), `no ${secret}`);
        // A schema without the approved columns (an older or newer release): the file is left out and named
        // incomplete, never widened to the whole row. A table not made yet is simply not there.
        await d.prepare('ALTER TABLE agent_schedule_reminders RENAME COLUMN schedule_id TO schedule_ref').run();
        await d.prepare('ALTER TABLE agent_schedule_reminders RENAME COLUMN created_at TO made_at').run();
        try {
            const cut = await accountData.exportPart(d, 20, { subjects: [DANA] });
            assert.ok(!cut.files.some((f) => f.name === 'agent_schedule_reminders.json') && cut.truncated.includes('agent_schedule_reminders.json'), JSON.stringify(cut.truncated));
            assert.ok(!JSON.stringify(cut.files).includes('scd_toy'), 'no reminder row, whole or in part');
            assert.ok(validate('network.account-export-part@1', { subject: DANA, ...cut }).valid);
        } finally {
            await d.prepare('ALTER TABLE agent_schedule_reminders RENAME COLUMN schedule_ref TO schedule_id').run();
            await d.prepare('ALTER TABLE agent_schedule_reminders RENAME COLUMN made_at TO created_at').run();
        }
        await d.prepare('ALTER TABLE agent_schedule_reminders RENAME TO agent_schedule_reminders_later').run();
        try {
            const none = await accountData.exportPart(d, 20, { subjects: [DANA] });
            assert.ok(!none.files.some((f) => f.name === 'agent_schedule_reminders.json') && !none.truncated.includes('agent_schedule_reminders.json'), 'an absent table is not a cut file');
        } finally { await d.prepare('ALTER TABLE agent_schedule_reminders_later RENAME TO agent_schedule_reminders').run(); }
        // A moderator's export has the bans and approvals she made, without the other people's addresses.
        const madeBans = byName['bans.json'].filter((b) => b.banned_by === 20);
        assert.deepStrictEqual(madeBans.map((b) => b.reason).sort(), ['flood', 'spam'], 'the bans she made are in her export');
        for (const b of madeBans) assert.ok(!('ip_address' in b) && !('anon_id' in b), `no viewer address in a ban she made: ${JSON.stringify(b)}`);
        assert.ok(byName['approved_ips.json'].length === 1 && !('ip_address' in byName['approved_ips.json'][0]), 'no address in an approval she made');
        for (const ip of ['203.0.113.7', '203.0.113.8', 'anon-guest-9', '192.0.2.5']) assert.ok(!text.includes(ip), `no ${ip} in the moderator's export`);
        assert.strictEqual(byName['bans.json'].find((b) => b.user_id === 20).ip_address, '198.51.100.20', 'a ban of her keeps her own address');
        // The banned person's own export still shows their row with their address.
        const yuri = Object.fromEntries((await accountData.exportPart(d, 22)).files.map((f) => [f.name, f.content]));
        assert.strictEqual(yuri['bans.json'].find((b) => b.user_id === 22).ip_address, '203.0.113.7', 'the banned person sees their own ban');
        assert.strictEqual(await accountData.apply(exp, { send }), 'unchanged', 'a redelivery sends nothing twice');
        assert.strictEqual(sent.length, 1);
        const lone = envelope('network.account.export_requested', { export_id: `exp_${ulid()}`, subject: NOBODY, requested_at: new Date().toISOString(), deadline: new Date(Date.now() + 1800000).toISOString() });
        assert.strictEqual(await accountData.apply(lone, { send }), 'exported');
        assert.deepStrictEqual(sent[1].body.files, [], 'no Live account: an empty part, so the export does not wait');

        // ── Deletion ──
        // The sandbox registry and its check-in history name people by subject: seed Dana's (under the event's subject
        // and under the older subject linked to her Live account) and Xena's, prove only Dana's go, under both.
        await d.prepare("INSERT INTO agent_sandbox_workers (id, subject, service, isolation, status, last_seen_at) VALUES ('sbw_dana', ?, 'svc:sandbox', '{}'::jsonb, 'ready', 1), ('sbw_dana_old', ?, 'svc:sandbox', '{}'::jsonb, 'ready', 1), ('sbw_xena', ?, 'svc:sandbox', '{}'::jsonb, 'ready', 1)").run(DANA, DANA_OLD, XENA);
        await d.prepare("INSERT INTO agent_sandbox_worker_checkins (id, worker_id, subject, service, principal, isolation, assets, checked_at) VALUES ('sbwc_dana', 'sbw_dana', ?, 'svc:sandbox', 'svc:sandbox', '{}'::jsonb, 'null'::jsonb, 2), ('sbwc_dana_old', 'sbw_dana_old', ?, 'svc:sandbox', 'svc:sandbox', '{}'::jsonb, 'null'::jsonb, 2), ('sbwc_xena', 'sbw_xena', ?, 'svc:sandbox', 'svc:sandbox', '{}'::jsonb, 'null'::jsonb, 2)").run(DANA, DANA_OLD, XENA);
        const del = envelope('network.account.deleted', { deletion_id: `del_${ulid()}`, subject: DANA, requested_at: new Date(Date.now() - 30 * 86400000).toISOString(), deleted_at: new Date().toISOString() });
        failNext = true;
        await assert.rejects(accountData.apply(del, { send }), /confirmation refused: 503/, 'a failed confirmation is redelivered');
        assert.strictEqual(await n('SELECT COUNT(*) AS n FROM follows WHERE follower_id = 20 OR streamer_id = 20'), 0, 'follows both ways');
        assert.strictEqual(await n('SELECT COUNT(*) AS n FROM channel_points WHERE user_id = 20 OR streamer_id = 20'), 0, 'channel points both ways');
        assert.strictEqual(await n('SELECT COUNT(*) AS n FROM follows'), 1, "others' follows stay");
        assert.strictEqual(await n('SELECT COUNT(*) AS n FROM agent_schedule_reminders WHERE subject_id = ?', DANA), 0, 'her schedule reminders are erased by subject');
        assert.strictEqual(await n('SELECT COUNT(*) AS n FROM agent_schedule_reminders WHERE subject_id = ?', OTHER), 1, "another follower's reminder stays");
        assert.strictEqual(await n('SELECT COUNT(*) AS n FROM subject_projection WHERE subject_id = ?', DANA), 0, 'the projection of her Network profile is erased');
        assert.strictEqual(await n('SELECT COUNT(*) AS n FROM streams WHERE user_id = 20'), 0);
        assert.strictEqual((await n('SELECT COUNT(*) AS n FROM managed_streams WHERE user_id = 20')) + (await n('SELECT COUNT(*) AS n FROM api_tokens WHERE user_id = 20')) + (await n("SELECT COUNT(*) AS n FROM linked_accounts WHERE user_id = 20")), 0);
        assert.strictEqual(await n('SELECT COUNT(*) AS n FROM linked_accounts WHERE subject_id = ?', DANA), 0, 'no link still names her Network subject');
        assert.strictEqual(await n('SELECT COUNT(*) AS n FROM coin_transactions WHERE user_id = 20'), 2, 'points history kept');
        assert.strictEqual(await n('SELECT COUNT(*) AS n FROM agent_sandbox_workers WHERE subject IN (?, ?)', DANA, DANA_OLD) + await n('SELECT COUNT(*) AS n FROM agent_sandbox_worker_checkins WHERE subject IN (?, ?)', DANA, DANA_OLD), 0, 'the sandbox registry and its check-in history go with the person, under both subjects');
        assert.strictEqual(await n('SELECT COUNT(*) AS n FROM agent_sandbox_worker_checkins WHERE subject = ?', XENA), 1, "another person's check-in history stays");
        assert.strictEqual(await n('SELECT COUNT(*) AS n FROM agent_schedule_reminders WHERE subject_id IN (?, ?)', DANA, DANA_OLD), 0, 'her reminders go, under both subjects');
        assert.strictEqual(await n('SELECT COUNT(*) AS n FROM agent_schedule_reminders WHERE subject_id = ?', XENA), 1, "others' reminders stay");
        const tomb = await d.prepare('SELECT username, email, bio, deleted_at FROM users WHERE id = 20').get();
        assert.deepStrictEqual([tomb.username, tomb.email, tomb.bio, !!tomb.deleted_at], ['deleted-20', null, null, true]);
        await d.prepare("INSERT INTO users (username, password_hash) VALUES ('dana', '$sso$')").run();
        assert.strictEqual(await accountData.apply(del, { send }), 'confirmed', 'the retry confirms without erasing again');
        const conf = sent[2];
        assert.strictEqual(conf.path, `/internal/account-deletions/${del.payload.deletion_id}/confirmations`);
        assert.ok(validate('network.account-deletion-confirmation@1', conf.body).valid, JSON.stringify(validate('network.account-deletion-confirmation@1', conf.body).errors));
        assert.ok(conf.body.erased.follows >= 2 && conf.body.erased.streams === 1 && conf.body.erased.accounts === 1, JSON.stringify(conf.body.erased));
        assert.strictEqual(conf.body.erased.agent_schedule_reminders, 3, JSON.stringify(conf.body.erased));
        assert.ok(conf.body.retained.coin_transactions === 2 && !('transactions' in conf.body.retained), JSON.stringify(conf.body.retained));
        assert.strictEqual(await accountData.apply(del, { send }), 'unchanged');
        assert.strictEqual(sent.length, 3);

        // The reminders' cleanup migration: one file, numbered after every migration main has run (openvibe-sdk refuses
        // two files with one number before applying either, so the merged release would not start), and it applies on a
        // database as production stands. Only the files numbered below it are copied: a migration added later numbers
        // after it and is that change's own to prove.
        {
            const dir = path.join(__dirname, '..', 'migrations');
            const files = fs.readdirSync(dir).filter((f) => f.endsWith('.sql')).sort();
            const mine = files.filter((f) => /^\d{4}_erase_deleted_reminders\.sql$/.test(f));
            assert.strictEqual(mine.length, 1, 'one migration erases the reminders left behind');
            const ours = mine[0];
            assert.deepStrictEqual(files.filter((f) => f.slice(0, 4) === ours.slice(0, 4)), [ours], 'no other migration shares its number');
            const below = files.filter((f) => f < ours);
            for (const f of ['0093_rundown_view_refs.sql', '0094_stream_memories_source.sql', '0095_channels_ai_derivation_generation.sql']) {
                assert.ok(below.includes(f), `main's ${f} is numbered below it`);
            }
            const sql = fs.readFileSync(path.join(dir, ours), 'utf8');
            assert.match(sql, /^-- phase: migrate\n/);
            const { createDb } = require('openvibe-sdk/db');
            const silent = { log() {}, warn() {}, error() {} };
            const tmp = fs.mkdtempSync(path.join(require('os').tmpdir(), 'ov-reminders-mig-'));
            for (const f of below) fs.copyFileSync(path.join(dir, f), path.join(tmp, f));
            const prod = createDb({ pglite: true, service: 'live-migrate', max: 1, log: silent });
            try {
                await prod.migrate({ dir: tmp, log: silent });
                // A deletion applied by the release before this one, which left the person's reminder; another follower's beside it.
                const GONE = ids.newId('user'), STAYS = ids.newId('user');
                await prod.exec("INSERT INTO users (id, username, password_hash) OVERRIDING SYSTEM VALUE VALUES (7, 'host', '$sso$')");
                await prod.exec("INSERT INTO agent_stream_schedules (id, user_id, title, task, starts_at) VALUES ('scd_mig', 7, 'later', '{}', now() + interval '1 hour')");
                await prod.exec("INSERT INTO account_data_events (id, kind, subject, outcome, sent_at) VALUES ($1, 'deletion', $2, '{}', now())", [`del_${ulid()}`, GONE]);
                await prod.exec("INSERT INTO agent_schedule_reminders (schedule_id, subject_id) VALUES ('scd_mig', $1), ('scd_mig', $2)", [GONE, STAYS]);
                fs.copyFileSync(path.join(dir, ours), path.join(tmp, ours));
                const out = await prod.migrate({ dir: tmp, log: silent });
                assert.deepStrictEqual(out.applied.map((m) => `${m.id}_${m.name}.sql`), [ours], 'it applies after every migration already run');
                assert.deepStrictEqual(out.held, [], 'nothing held');
                const left = (await prod.many("SELECT subject_id FROM agent_schedule_reminders WHERE schedule_id = 'scd_mig'")).map((r) => r.subject_id);
                assert.deepStrictEqual(left, [STAYS], "the deleted person's reminder goes; another follower's stays");
                await prod.exec(sql);
                assert.strictEqual((await prod.many('SELECT subject_id FROM agent_schedule_reminders')).length, 1, 'idempotent');
            } finally {
                await prod.close();
                fs.rmSync(tmp, { recursive: true, force: true });
            }
        }

        // Through the signed endpoint: another source is ignored (204, nothing sent), and a bad payload too.
        assert.strictEqual(await deliver({ ...envelope('network.account.deleted', { deletion_id: `del_${ulid()}`, subject: XENA, requested_at: new Date().toISOString(), deleted_at: new Date().toISOString() }), source: 'media' }), 204);
        assert.strictEqual(await n('SELECT COUNT(*) AS n FROM users WHERE id = 21 AND deleted_at IS NULL'), 1, 'xena untouched');
        assert.strictEqual(await networkEvents.apply({ event_id: ids.newId('event'), event_type: 'network.account.deleted', source: 'network', payload: { deletion_id: 'x', subject: XENA } }), 'ignored:payload');

        // A deletion whose reminder erase fails (a statement timeout, a restart) is redelivered. The older subject is
        // known only from the linked accounts the same deletion removes, so both are erased together or not at all:
        // the retry still finds her reminders under both subjects.
        const QUINN = ids.newId('user'), QUINN_OLD = ids.newId('user'), SCD = `scd_${ulid()}`;
        await d.prepare("INSERT INTO users (id, username, password_hash) OVERRIDING SYSTEM VALUE VALUES (24, 'quinn', '$sso$')").run();
        await d.prepare("INSERT INTO linked_accounts (user_id, service, service_user_id, service_username, subject_id) VALUES (24, 'network', '240', 'quinn', ?), (24, 'network', '239', 'quinn', ?)").run(QUINN, QUINN_OLD);
        await d.prepare("INSERT INTO agent_stream_schedules (id, user_id, title, task, starts_at) VALUES (?, 22, 'soon', '{}', now() + interval '1 hour')").run(SCD);
        await d.prepare('INSERT INTO agent_schedule_reminders (schedule_id, subject_id) VALUES (?, ?), (?, ?)').run(SCD, QUINN, SCD, QUINN_OLD);
        const delQ = envelope('network.account.deleted', { deletion_id: `del_${ulid()}`, subject: QUINN, requested_at: new Date().toISOString(), deleted_at: new Date().toISOString() });
        const prepare = d.prepare;
        let timeouts = 0;
        d.prepare = function (sql, ...rest) {
            if (!timeouts && /^DELETE FROM "agent_schedule_reminders"/.test(String(sql))) { timeouts++; throw new Error('canceling statement due to statement timeout'); }
            return prepare.call(this, sql, ...rest);
        };
        try { await assert.rejects(accountData.apply(delQ, { send }), /statement timeout/); } finally { d.prepare = prepare; }
        assert.strictEqual(timeouts, 1, 'the reminder erase was reached and failed');
        assert.strictEqual(await accountData.apply(delQ, { send }), 'erased', 'the redelivery erases');
        assert.strictEqual(await n('SELECT COUNT(*) AS n FROM agent_schedule_reminders WHERE subject_id IN (?, ?)', QUINN, QUINN_OLD), 0, 'her reminders go on the retry, under both subjects');
        assert.strictEqual(sent[sent.length - 1].body.erased.agent_schedule_reminders, 2, JSON.stringify(sent[sent.length - 1].body.erased));

        // A deleted subject with no Live account at all (a reminder from before the link check) still loses their
        // reminders: the erase by the event's own subject runs even when there is no Live user to erase.
        const LONE = ids.newId('user');
        await d.prepare('INSERT INTO agent_schedule_reminders (schedule_id, subject_id) VALUES (?, ?)').run(SCD, LONE);
        // Their export, asked for with no Live account linked any more, still carries that reminder: it names their subject.
        const expL = envelope('network.account.export_requested', { export_id: `exp_${ulid()}`, subject: LONE, requested_at: new Date().toISOString(), deadline: new Date(Date.now() + 1800000).toISOString() });
        assert.strictEqual(await accountData.apply(expL, { send }), 'exported');
        const partL = sent[sent.length - 1].body;
        assert.ok(validate('network.account-export-part@1', partL).valid, JSON.stringify(validate('network.account-export-part@1', partL).errors));
        assert.deepStrictEqual(partL.files.map((f) => f.name), ['agent_schedule_reminders.json'], 'only the rows that name them; no profile');
        assert.deepStrictEqual(partL.files[0].content.map((r) => [Object.keys(r).sort(), r.schedule_id]), [[['created_at', 'schedule_id'], SCD]]);
        assert.ok(!JSON.stringify(partL).includes(QUINN), "no one else's subject");
        const delL = envelope('network.account.deleted', { deletion_id: `del_${ulid()}`, subject: LONE, requested_at: new Date().toISOString(), deleted_at: new Date().toISOString() });
        assert.strictEqual(await accountData.apply(delL, { send }), 'erased');
        assert.strictEqual(await n('SELECT COUNT(*) AS n FROM agent_schedule_reminders WHERE subject_id = ?', LONE), 0, 'a subject without a Live account loses their reminders');
        assert.deepStrictEqual(sent[sent.length - 1].body.erased, { agent_schedule_reminders: 1 }, 'only the reminder, no account');

        // A reminder whose subject the route read before the person's deletion applied is refused: a deleted person is
        // not put back on the list. A linked person still sets theirs.
        const schedules = require('../server/agent-streams/schedules');
        await assert.rejects(schedules.remind(SCD, DANA), (e) => e.status === 409 && e.code === 'no_subject');
        assert.strictEqual(await n('SELECT COUNT(*) AS n FROM agent_schedule_reminders WHERE subject_id = ?', DANA), 0, 'no reminder for a deleted subject');
        assert.deepStrictEqual(await schedules.remind(SCD, XENA), { reminders: 1, reminded: true });
    } finally {
        server.close();
    }
    console.log('account export and deletion: all checks passed');
})().catch((e) => { console.error(e); process.exit(1); });
