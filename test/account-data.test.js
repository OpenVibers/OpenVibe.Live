'use strict';
// Account export and deletion → Live (roadmap WS-B task 7, ADR-033): through POST /internal/network-events (signed),
// network.account.export_requested sends Live's part to Network (the profile and the person's rows per table, no
// stream keys or token hashes; an empty part for someone with no Live account), and network.account.deleted erases the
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

const DANA = ids.newId('user'), XENA = ids.newId('user'), NOBODY = ids.newId('user');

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
            const exempt = {};
            for (const t of accountData.FROZEN) exempt[t] = 'a frozen table Media or Community owns and erases itself';
            for (const t of accountData.RETAIN) exempt[t] = 'a ledger the law keeps: money, moderation or an audit trail';
            const chatTables = ['channel_moderators', 'channel_moderation_settings', 'user_tags', 'chat_ai_summaries', 'chat_timeline_events'];
            for (const t of chatTables) exempt[t] = 'Chat owns and erases it';
            exempt.hidden_relay_users = 'a moderation record of a relay account hidden from a channel, kept for accountability';
            exempt.config_snapshots = 'the configuration journal: created_by/activated_by are actor refs, not an account row';
            // The sharing system's rows name people by canonical subject (jsonb), so the user_id scan cannot see them;
            // server/auth/account-data.js erases them by subject in the same deletion (subject and owner records).
            exempt.shares = 'sharing: the person\'s own shares, erased by subject (eraseSharing)';
            exempt.share_members = 'sharing: membership by subject, erased by subject (eraseSharing)';
            exempt.share_access_requests = 'sharing: access requests by subject, erased by subject (eraseSharing)';
            exempt.share_transfers = 'sharing: offers by subject, erased by subject (eraseSharing)';
            exempt.agent_view_tickets = 'agent streams: view tickets carry the viewer\'s subject; the rows go with the stream (managed_streams cascade)';
            exempt.agent_sandbox_workers = 'agent streams: the sandbox worker registry names the person it works for by canonical subject; erased by subject in the same deletion (eraseSandboxWorkers)';
            exempt.agent_sandbox_worker_checkins = 'agent streams: the sandbox worker authorization records name the person the worker works for by canonical subject; erased by subject with the registry row in the same deletion (eraseSandboxWorkers)';
            // Person-named columns beside the user_id the erase goes by, not a second owner:
            exempt['linked_accounts.subject_id'] = 'the Network subject of the row\'s own user_id: deletion finds the user by it (liveUserOf) and deletes the row by user_id';
            exempt['robotstreamer_integrations.owner_id'] = 'RobotStreamer\'s own id for the robot owner (from its token), not an OpenVibe person; the row goes by user_id';
            exempt.subject_projection = 'a copy of the person\'s Network profile (Network exports the original); erased by subject in the same deletion';
            // Every other table with a person column is handled by the schema-driven export and erase below, and the
            // subject-keyed ones by subject: Live's own export and erase (server/auth/account-data.js), each named with
            // the owner columns that code goes by (openvibe-sdk 0.252 refuses a bare name in tables).
            const handled = [...cols].filter(([t]) => !chatTables.includes(t)).map(([t, list]) => ({ table: t, handles: list.map((c) => c.col) }))
                .concat(accountData.SUBJECT_TABLES.map(([t, col]) => ({ table: t, handles: [col] })));
            const missing = await uncovered(d, { tables: handled, exempt });
            assert.deepStrictEqual(missing, [], `a table with a person column is neither covered nor exempted: ${missing.join(', ')}`);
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
        assert.deepStrictEqual((byName['agent_schedule_reminders.json'] || []).map((r) => [r.schedule_id, r.subject_id]), [['scd_xena', DANA]], 'her schedule reminders, and nobody else\'s, are in her export');
        assert.deepStrictEqual(byName['follows.json'].map((f) => [f.follower_id, f.streamer_id]).sort(), [[20, 21], [22, 20]]);
        assert.ok(byName['coin_transactions.json'], 'points history is theirs to see (money history is OpenVibe.Billing\'s)');
        const text = JSON.stringify(part);
        for (const secret of ['sk_live_secret_dana', 'hash-secret-dana', '$sso$']) assert.ok(!text.includes(secret), `no ${secret}`);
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
        // The sandbox registry and its check-in history name people by subject: seed Dana's and Xena's, prove only Dana's go.
        await d.prepare("INSERT INTO agent_sandbox_workers (id, subject, service, isolation, status, last_seen_at) VALUES ('sbw_dana', ?, 'svc:sandbox', '{}'::jsonb, 'ready', 1), ('sbw_xena', ?, 'svc:sandbox', '{}'::jsonb, 'ready', 1)").run(DANA, XENA);
        await d.prepare("INSERT INTO agent_sandbox_worker_checkins (id, worker_id, subject, service, principal, isolation, assets, checked_at) VALUES ('sbwc_dana', 'sbw_dana', ?, 'svc:sandbox', 'svc:sandbox', '{}'::jsonb, 'null'::jsonb, 2), ('sbwc_xena', 'sbw_xena', ?, 'svc:sandbox', 'svc:sandbox', '{}'::jsonb, 'null'::jsonb, 2)").run(DANA, XENA);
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
        assert.strictEqual(await n('SELECT COUNT(*) AS n FROM agent_sandbox_workers WHERE subject = ?', DANA) + await n('SELECT COUNT(*) AS n FROM agent_sandbox_worker_checkins WHERE subject = ?', DANA), 0, 'the sandbox registry and its check-in history go with the person');
        assert.strictEqual(await n('SELECT COUNT(*) AS n FROM agent_sandbox_worker_checkins WHERE subject = ?', XENA), 1, "another person's check-in history stays");
        const tomb = await d.prepare('SELECT username, email, bio, deleted_at FROM users WHERE id = 20').get();
        assert.deepStrictEqual([tomb.username, tomb.email, tomb.bio, !!tomb.deleted_at], ['deleted-20', null, null, true]);
        await d.prepare("INSERT INTO users (username, password_hash) VALUES ('dana', '$sso$')").run();
        assert.strictEqual(await accountData.apply(del, { send }), 'confirmed', 'the retry confirms without erasing again');
        const conf = sent[2];
        assert.strictEqual(conf.path, `/internal/account-deletions/${del.payload.deletion_id}/confirmations`);
        assert.ok(validate('network.account-deletion-confirmation@1', conf.body).valid, JSON.stringify(validate('network.account-deletion-confirmation@1', conf.body).errors));
        assert.ok(conf.body.erased.follows >= 2 && conf.body.erased.streams === 1 && conf.body.erased.accounts === 1 && conf.body.erased.agent_schedule_reminders === 1, JSON.stringify(conf.body.erased));
        assert.ok(conf.body.retained.coin_transactions === 2 && !('transactions' in conf.body.retained), JSON.stringify(conf.body.retained));
        assert.strictEqual(await accountData.apply(del, { send }), 'unchanged');
        assert.strictEqual(sent.length, 3);

        // Through the signed endpoint: another source is ignored (204, nothing sent), and a bad payload too.
        assert.strictEqual(await deliver({ ...envelope('network.account.deleted', { deletion_id: `del_${ulid()}`, subject: XENA, requested_at: new Date().toISOString(), deleted_at: new Date().toISOString() }), source: 'media' }), 204);
        assert.strictEqual(await n('SELECT COUNT(*) AS n FROM users WHERE id = 21 AND deleted_at IS NULL'), 1, 'xena untouched');
        assert.strictEqual(await networkEvents.apply({ event_id: ids.newId('event'), event_type: 'network.account.deleted', source: 'network', payload: { deletion_id: 'x', subject: XENA } }), 'ignored:payload');
    } finally {
        server.close();
    }
    console.log('account export and deletion: all checks passed');
})().catch((e) => { console.error(e); process.exit(1); });
