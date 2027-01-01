'use strict';
/**
 * Agent streams: narrowing the audience on the Share sheet narrows the stream (12-31).
 *
 * The Share sheet keeps its own audience (Only me, Specific people, Anyone with the link), but an unlisted stream's link
 * and a public stream are Live's visibility column, which only the owner's own switch moved. So choosing Only me or
 * Specific people on the sheet of an unlisted stream left the old link opening it, and every link ticket renewing for
 * four hours. Now the sheet's narrower audience moves the visibility down with it:
 *
 *   - unlisted, then Only me: the link no longer opens it, the link tickets stop (renew 403, read 404); the owner's go on;
 *   - unlisted, then Specific people: the link stops; the person on the share opens it;
 *   - public, then Anyone with the link: it is unlisted, so it is no longer open to all;
 *   - a wider audience on the sheet never widens the stream;
 *   - saving the sheet's audience again, unchanged, brings a stream left wider than it down (resave-legacy-link);
 *   - the narrowing commits with the sheet (the sharing system's onAudienceChange hook): a read that fails after the
 *     sheet answered cannot leave it undone, and a narrowing that fails refuses the sheet's write, so neither moves;
 *   - a caller that left before the answer reached them is followed all the same (their removed people's tickets);
 *   - the viewers already watching go once the sheet's write commits, never before it and never when it rolls back,
 *     also when the stream's row cannot be read back after its write (readback-rollback).
 *
 * Sign-in is stubbed with an x-test-user header (as agent-share-ended-tickets.test.js does); everything after that is
 * production.
 *
 *   node test/agent-share-audience-narrowed.test.js
 */
const assert = require('assert');
const http = require('http');
const express = require('express');

process.env.NODE_ENV = 'test';
const quiet = console.log;
console.log = (...a) => { if (!/^\[/.test(String(a[0]))) quiet(...a); };
console.warn = () => {};
console.error = () => {};

const SID = { ann: 'usr_01JAB2C3D4E5F6G7H8J9K0SNA1', bob: 'usr_01JAB2C3D4E5F6G7H8J9K0SNB2', cat: 'usr_01JAB2C3D4E5F6G7H8J9K0SNC3' };
// Ids of this file's own, so it runs beside the other agent-stream tests on one database.
const ANN = 9391;
const BOB = 9392;
const CAT = 9393;

let failures = 0;
async function check(name, fn) {
    try { await fn(); quiet('  ✓', name); }
    catch (e) { failures++; quiet('  ✗', name, '\n     ', (e.stack || String(e)).split('\n').slice(0, 8).join('\n      ')); }
}

(async () => {
    const db = require('../server/db/database');
    await db.initDb();
    const raw = db.getDb();
    const addUser = async (id, username, role) => await raw.prepare(
        `INSERT INTO users (id, username, display_name, email, password_hash, role, is_owner) OVERRIDING SYSTEM VALUE
         VALUES (?, ?, ?, ?, 'x', ?, 0) ON CONFLICT (id) DO NOTHING`).run(id, username, username, `${username}@x`, role);
    await addUser(ANN, 'snann', 'streamer');
    await addUser(BOB, 'snbob', 'user');
    await addUser(CAT, 'sncat', 'user');
    const link = async (uid, sid) => await raw.prepare("INSERT INTO linked_accounts (user_id, service, service_user_id, subject_id) VALUES (?, 'network', ?, ?) ON CONFLICT DO NOTHING").run(uid, String(100 + uid), sid);
    await link(ANN, SID.ann); await link(BOB, SID.bob); await link(CAT, SID.cat);

    const service = require('../server/agent-streams/service');
    const tickets = require('../server/agent-streams/tickets');
    const sharing = require('../server/agent-streams/sharing');
    const networkInTx = [];
    const names = { [SID.ann]: 'snann', [SID.bob]: 'snbob', [SID.cat]: 'sncat' };
    sharing._setNetwork({
        json: async ({ path, json, query }) => {
            networkInTx.push(db.getDb().inTransaction());
            if (path === '/internal/identity/resolve-batch') {
                const results = {};
                for (const id of (json && json.subject_ids) || []) results[id] = { subject: { type: 'user', id }, username: names[id] || 'someone', display_name: names[id] || 'someone', avatar_url: null };
                return { results };
            }
            if (path === '/internal/identity/resolve') {
                const wanted = String((query && query.username) || '').toLowerCase();
                const id = Object.keys(names).find((k) => names[k] === wanted);
                return id ? { subject: { type: 'user', id }, username: names[id], display_name: names[id], avatar_url: null } : null;
            }
            return {};
        },
    });
    const users = { [ANN]: await db.getUserById(ANN), [BOB]: await db.getUserById(BOB), [CAT]: await db.getUserById(CAT) };

    const app = express();
    app.use(express.json());
    app.use((req, res, next) => { req.user = users[req.get('x-test-user')] || null; next(); });
    app.use('/api/streams/agent', require('../server/agent-streams/routes'));
    // The sharing system's own router, as server/index.js mounts it, with the same watcher in front.
    const shareRouter = sharing.router({
        authenticate: async (req) => {
            const user = users[req.get('x-test-user')] || null;
            if (!user) return null;
            const subject = await require('../server/agent-streams/auth').viewerSubject(user);
            return subject ? { subject: { type: 'user', id: subject }, staff: false } : null;
        },
        describe: async () => ({}),
    });
    assert.ok(shareRouter, 'the pinned openvibe-sdk has sharing');
    app.use((req, res, next) => { sharing.watchShareWrite(req, res); shareRouter(req, res, next); });
    const server = await new Promise((ok) => { const s = http.createServer(app).listen(0, '127.0.0.1', () => ok(s)); });
    const base = `http://127.0.0.1:${server.address().port}`;
    const call = async (method, path, { as = ANN, body, headers = {} } = {}) => {
        const res = await fetch(`${base}${path}`, {
            method,
            headers: { 'Content-Type': 'application/json', 'x-test-user': String(as), ...headers },
            body: body === undefined ? undefined : JSON.stringify(body),
        });
        const text = await res.text();
        let data; try { data = JSON.parse(text); } catch { data = text; }
        return { status: res.status, data };
    };

    const make = async (visibility) => {
        const row = await service.create({ user: users[ANN], title: 'Narrowed desk', task: { source: 'node', ref: 'sn1', title: 'Work' }, visibility });
        return { id: row.public_id, ms: row.managed_stream_id, k: row.unlisted_secret || null };
    };
    // The owner's Share sheet saves an audience (and its people), and its follow-up is waited for.
    const sheet = async (id, audience, members = []) => {
        const put = await call('PUT', `/api/v1/agent-stream/${id}/share`, {
            as: ANN,
            body: { audience, members: members.map((s) => ({ subject: { type: 'user', id: s }, role: 'viewer' })) },
            headers: { 'sec-fetch-site': 'same-origin' },
        });
        assert.strictEqual(put.status, 200, `share PUT answered ${put.status} ${JSON.stringify(put.data)}`);
        await sharing._followed();
    };
    const read = async (s, { as = 0, k = null, vt = null } = {}) => {
        const q = new URLSearchParams();
        if (k) q.set('k', k);
        if (vt) q.set('vt', vt);
        return await call('GET', `/api/streams/agent/${s.id}${q.size ? `?${q}` : ''}`, { as });
    };
    const renew = async (s, ticket, as = 0) => await call('POST', `/api/streams/agent/${s.id}/view-ticket`, { as, body: { renew: ticket } });
    const visibilityOf = async (s) => (await service.getByManagedStreamId(s.ms)).visibility;

    try {
        quiet('agent streams: a narrower audience on the Share sheet narrows the stream');
        await check('unlisted, then Only me: the link and its tickets stop; the owner\'s go on', async () => {
            const s = await make('unlisted');
            const guest = await read(s, { k: s.k });
            assert.strictEqual(guest.status, 200, `the link opens it first (${JSON.stringify(guest.data)})`);
            const linkTicket = guest.data.view_ticket;
            assert.match(linkTicket, /^wvt_/);
            const renewed = (await renew(s, linkTicket)).data.ticket;
            assert.match(renewed, /^wvt_/, 'and the link ticket renews');
            const owner = (await read(s, { as: ANN })).data.view_ticket;

            await sheet(s.id, 'private');
            assert.strictEqual(await visibilityOf(s), 'private', 'the stream is private now');
            assert.strictEqual((await read(s, { k: s.k })).status, 404, 'the old link no longer opens it');
            assert.strictEqual((await read(s, { k: s.k, as: BOB })).status, 404, 'not signed in either');
            for (const [label, t] of [['the first ticket', linkTicket], ['a renewed ticket', renewed]]) {
                assert.strictEqual((await renew(s, t)).status, 403, `${label} no longer renews`);
                assert.strictEqual((await read(s, { vt: t })).status, 404, `${label} no longer reads`);
                assert.strictEqual(await tickets.findViewById(t, s.ms), null, `${label} is over`);
            }
            assert.strictEqual((await renew(s, owner, ANN)).status, 200, 'the owner\'s ticket still renews');
        });
        await check('unlisted, then Specific people: the link stops; the person on the share opens it', async () => {
            const s = await make('unlisted');
            const linkTicket = (await read(s, { k: s.k })).data.view_ticket;
            assert.match(linkTicket, /^wvt_/);
            await sheet(s.id, 'people', [SID.cat]);
            assert.strictEqual(await visibilityOf(s), 'private');
            assert.strictEqual((await read(s, { k: s.k, as: BOB })).status, 404, 'the link no longer opens it');
            assert.strictEqual((await renew(s, linkTicket)).status, 403, 'the link ticket no longer renews');
            const cat = await read(s, { as: CAT });
            assert.strictEqual(cat.status, 200, `the person on the share opens it (${JSON.stringify(cat.data)})`);
            assert.strictEqual((await renew(s, cat.data.view_ticket, CAT)).status, 200, 'and renews');
            const share = await db.get('SELECT audience FROM shares WHERE service = ? AND kind = ? AND resource_id = ?', ['live', 'agent-stream', s.id]);
            assert.strictEqual(share.audience, 'people', 'the sheet still says Specific people (not told Only me back)');
        });
        await check('by-name: the sheet adds a person by name (as ov-share does for an unchecked name) and narrows the stream', async () => {
            const s = await make('unlisted');
            const put = await call('PUT', `/api/v1/agent-stream/${s.id}/share`, {
                as: ANN, body: { audience: 'people', members: [{ name: 'sncat', role: 'viewer' }], notify: true }, headers: { 'sec-fetch-site': 'same-origin' },
            });
            await sharing._followed();
            assert.strictEqual(put.status, 200, `the sheet saves (${put.status} ${JSON.stringify(put.data)})`);
            assert.strictEqual(await visibilityOf(s), 'private', 'the stream is private now');
            assert.strictEqual((await read(s, { as: CAT })).status, 200, 'the person named opens it');
            // The same names saved again on a stream an older release left wider than its sheet: the resave repairs it.
            const p = await make('public');
            await db.run("UPDATE shares SET audience = 'people' WHERE service = ? AND kind = ? AND resource_id = ?", ['live', 'agent-stream', p.id]);
            const again = await call('PUT', `/api/v1/agent-stream/${p.id}/share`, {
                as: ANN, body: { audience: 'people', members: [{ name: 'sncat', role: 'viewer' }] }, headers: { 'sec-fetch-site': 'same-origin' },
            });
            await sharing._followed();
            assert.strictEqual(again.status, 200, `the resave saves (${again.status} ${JSON.stringify(again.data)})`);
            assert.strictEqual(await visibilityOf(p), 'private', 'and the stream comes down to the sheet');
        });
        await check('slow-network: Network is never asked while the sheet holds a transaction (a slow answer would hold its locks)', async () => {
            const s = await make('public');
            await db.run("UPDATE shares SET audience = 'link' WHERE service = ? AND kind = ? AND resource_id = ?", ['live', 'agent-stream', s.id]);
            networkInTx.length = 0;
            const put = await call('PUT', `/api/v1/agent-stream/${s.id}/share`, {
                as: ANN, body: { audience: 'link', members: [{ subject: { type: 'user', id: SID.bob }, role: 'viewer' }] }, headers: { 'sec-fetch-site': 'same-origin' },
            });
            await sharing._followed();
            assert.strictEqual(put.status, 200, `the sheet saves (${put.status} ${JSON.stringify(put.data)})`);
            assert.ok(networkInTx.length > 0, 'Network was asked for the person');
            assert.deepStrictEqual(networkInTx.filter(Boolean), [], 'never from inside a transaction');
            assert.strictEqual(await visibilityOf(s), 'unlisted', 'and the resave still brings the stream down');
        });
        await check('public, then Anyone with the link: it is no longer open to all', async () => {
            const s = await make('public');
            assert.strictEqual((await read(s)).status, 200, 'public: anyone opens it');
            await sheet(s.id, 'link');
            assert.strictEqual(await visibilityOf(s), 'unlisted');
            assert.strictEqual((await read(s)).status, 404, 'without the link it is not found');
        });
        await check('a wider audience on the sheet never widens the stream', async () => {
            const s = await make('private');
            await sheet(s.id, 'link');
            assert.strictEqual(await visibilityOf(s), 'private');
            const u = await make('unlisted');
            await sheet(u.id, 'public');
            assert.strictEqual(await visibilityOf(u), 'unlisted');
        });
        await check('resave-legacy-link: a sheet already at link on a public stream, saved at link again, makes it unlisted', async () => {
            // The persisted state an older release's failed follow-up left: the sheet says Anyone with the link, the
            // stream is still public. Saving the same audience again is the retry the doc promises.
            const s = await make('public');
            const where = ['live', 'agent-stream', s.id];
            await db.run("UPDATE shares SET audience = 'link' WHERE service = ? AND kind = ? AND resource_id = ?", where);
            assert.strictEqual(await visibilityOf(s), 'public', 'the mismatch to repair');
            await sheet(s.id, 'link');
            assert.strictEqual(await visibilityOf(s), 'unlisted', 'the resave narrows it');
            assert.strictEqual((await read(s)).status, 404, 'without the link it is not found');
            const share = await db.get('SELECT audience FROM shares WHERE service = ? AND kind = ? AND resource_id = ?', where);
            assert.strictEqual(share.audience, 'link', 'the sheet keeps its audience');
            // Only me left on an unlisted stream: saved again, the link stops.
            const u = await make('unlisted');
            await db.run("UPDATE shares SET audience = 'private' WHERE service = ? AND kind = ? AND resource_id = ?", ['live', 'agent-stream', u.id]);
            await sheet(u.id, 'private');
            assert.strictEqual(await visibilityOf(u), 'private');
            assert.strictEqual((await read(u, { k: u.k })).status, 404, 'the old link no longer opens it');
        });
        await check('resave-legacy-link: an aligned resave changes nothing, and a private stream is never widened', async () => {
            const u = await make('unlisted');
            await sheet(u.id, 'link');
            await sheet(u.id, 'link');
            assert.strictEqual(await visibilityOf(u), 'unlisted', 'aligned: unchanged');
            assert.strictEqual((await read(u, { k: u.k })).status, 200, 'the link still opens it');
            const p = await make('private');
            await db.run("UPDATE shares SET audience = 'link' WHERE service = ? AND kind = ? AND resource_id = ?", ['live', 'agent-stream', p.id]);
            await sheet(p.id, 'link');
            assert.strictEqual(await visibilityOf(p), 'private', 'private stays private');
            assert.strictEqual((await read(p)).status, 404);
        });
        await check('resave-legacy-link: a refused reconciliation refuses the resave, and nothing moves', async () => {
            const s = await make('public');
            const where = ['live', 'agent-stream', s.id];
            await db.run("UPDATE shares SET audience = 'link' WHERE service = ? AND kind = ? AND resource_id = ?", where);
            const get = db.get;
            let refused = 0;
            db.get = async function (sql, ...rest) {
                if (!refused && /FOR UPDATE OF a\b/.test(String(sql))) { refused++; throw new Error('lock refused once'); }
                return await get.call(this, sql, ...rest);
            };
            let put;
            try {
                put = await call('PUT', `/api/v1/agent-stream/${s.id}/share`, { as: ANN, body: { audience: 'link', members: [{ subject: { type: 'user', id: SID.cat }, role: 'viewer' }] }, headers: { 'sec-fetch-site': 'same-origin' } });
                await sharing._followed();
            } finally { db.get = get; }
            assert.strictEqual(refused, 1, 'the reconciliation\'s lock was refused');
            assert.ok(put.status >= 400, `the resave is refused (${put.status})`);
            assert.strictEqual(await visibilityOf(s), 'public', 'the stream is unchanged');
            const people = await db.all('SELECT subject FROM share_members WHERE service = ? AND kind = ? AND resource_id = ?', where);
            assert.strictEqual(people.length, 0, 'the save\'s people rolled back with it');
            await sheet(s.id, 'link');
            assert.strictEqual(await visibilityOf(s), 'unlisted', 'saving again narrows it');
        });
        await check('read-fails-once: the follow-up\'s read fails after the sheet answered; the stream is narrowed all the same', async () => {
            const s = await make('public');
            // The sheet commits and answers; the first read the follow-up makes afterwards (outside the sheet's
            // transaction) is refused once, then reads work again. The narrowing must not hang on that read.
            const get = db.get;
            let refused = 0;
            db.get = async function (sql, ...rest) {
                if (!refused && !db.getDb().inTransaction() && /\bFROM shares\b|ms\.public_id = \?/.test(String(sql))) {
                    refused++;
                    throw new Error('read refused once');
                }
                return await get.call(this, sql, ...rest);
            };
            try { await sheet(s.id, 'link'); } finally { db.get = get; }
            assert.strictEqual(refused, 1, 'the follow-up\'s read was refused');
            assert.strictEqual(await visibilityOf(s), 'unlisted', 'the stream is unlisted after the acknowledged change');
            assert.strictEqual((await read(s)).status, 404, 'without the link it is not found');
        });
        await check('read-fails-once: a refused narrowing refuses the sheet\'s write; both stay as they were, and a retry narrows', async () => {
            const s = await make('public');
            const get = db.get;
            let refused = 0;
            db.get = async function (sql, ...rest) {
                if (!refused && /FOR UPDATE OF a\b/.test(String(sql))) { refused++; throw new Error('lock refused once'); }
                return await get.call(this, sql, ...rest);
            };
            let put;
            try {
                put = await call('PUT', `/api/v1/agent-stream/${s.id}/share`, { as: ANN, body: { audience: 'link' }, headers: { 'sec-fetch-site': 'same-origin' } });
                await sharing._followed();
            } finally { db.get = get; }
            assert.strictEqual(refused, 1, 'the narrowing\'s read was refused');
            assert.ok(put.status >= 400, `the sheet's write is refused (${put.status})`);
            const share = await db.get('SELECT audience FROM shares WHERE service = ? AND kind = ? AND resource_id = ?', ['live', 'agent-stream', s.id]);
            assert.strictEqual(share.audience, 'public', 'the sheet still says Everyone');
            assert.strictEqual(await visibilityOf(s), 'public', 'the stream is unchanged');
            assert.strictEqual((await read(s)).status, 200, 'anyone still opens it');
            await sheet(s.id, 'link');
            assert.strictEqual(await visibilityOf(s), 'unlisted', 'the retry narrows it');
        });
        await check('the owner\'s own switch still moves the sheet, and the sheet\'s hook leaves it there', async () => {
            const s = await make('unlisted');
            const next = await service.setVisibility(await service.getByManagedStreamId(s.ms), 'public');
            assert.strictEqual(next.visibility, 'public');
            const share = await db.get('SELECT audience FROM shares WHERE service = ? AND kind = ? AND resource_id = ?', ['live', 'agent-stream', s.id]);
            assert.strictEqual(share.audience, 'public', 'the sheet follows the switch');
            assert.strictEqual(await visibilityOf(s), 'public', 'and the stream stays public');
        });
        await check('a caller that left before the answer reached them is followed all the same', async () => {
            const s = await make('private');
            await sheet(s.id, 'people', [SID.cat]);
            const cat = (await read(s, { as: CAT })).data.view_ticket;
            assert.match(cat, /^wvt_/, 'the person on the share opens it');
            // The sheet's write, made by the router before it answers: the person is taken off the share.
            await db.run('DELETE FROM share_members WHERE service = ? AND kind = ? AND resource_id = ?', ['live', 'agent-stream', s.id]);
            // The router ends its answer to a socket that is gone: 'finish' never comes.
            const { EventEmitter } = require('events');
            const res = Object.assign(new EventEmitter(), { statusCode: 200, end() { this.emit('close'); return this; } });
            assert.strictEqual(sharing.watchShareWrite({ method: 'PUT', url: `/api/v1/agent-stream/${s.id}/share` }, res), true);
            res.end('{}');
            await sharing._followed();
            assert.strictEqual(await tickets.findViewById(cat, s.ms), null, 'that person\'s ticket stopped');
            assert.strictEqual((await renew(s, cat, CAT)).status, 403, 'and no longer renews');
        });
        await check('resave-legacy-link: someone else, or nobody signed in, resaving the sheet moves nothing', async () => {
            const s = await make('public');
            await db.run("UPDATE shares SET audience = 'link' WHERE service = ? AND kind = ? AND resource_id = ?", ['live', 'agent-stream', s.id]);
            for (const as of [BOB, 0]) {
                const put = await call('PUT', `/api/v1/agent-stream/${s.id}/share`, { as, body: { audience: 'link' }, headers: { 'sec-fetch-site': 'same-origin' } });
                await sharing._followed();
                assert.ok(put.status >= 400, `refused (${put.status})`);
                assert.strictEqual(await visibilityOf(s), 'public', `the stream is not moved by ${as ? 'someone else' : 'a signed-out caller'}`);
            }
        });
        await check('resave-legacy-link: two resaves at once both answer, and the stream comes down', async () => {
            const s = await make('public');
            await db.run("UPDATE shares SET audience = 'link' WHERE service = ? AND kind = ? AND resource_id = ?", ['live', 'agent-stream', s.id]);
            const body = { audience: 'link', members: [{ name: 'sncat', role: 'viewer' }] };
            const both = await Promise.all([0, 1].map(() => call('PUT', `/api/v1/agent-stream/${s.id}/share`, { as: ANN, body, headers: { 'sec-fetch-site': 'same-origin' } })));
            await sharing._followed();
            assert.deepStrictEqual(both.map((r) => r.status), [200, 200], JSON.stringify(both.map((r) => r.data)));
            assert.strictEqual(await visibilityOf(s), 'unlisted');
            assert.strictEqual((await read(s)).status, 404, 'without the link it is not found');
        });
        await check('watching-guests: the viewers already watching go once the sheet commits, and not when it rolls back', async () => {
            // The viewer sockets and WHEP sessions (main's viewers.js): the doors are recorded, not real sockets.
            const broadcast = require('../server/streaming/broadcast-server');
            const whep = require('../server/streaming/whep-handler');
            const privacy = require('../server/agent-streams/recording-privacy');
            const doors = { broadcast: broadcast.closeAgentViewers, whep: whep.closeAgentViewers, queue: privacy.queue };
            const closes = [];
            broadcast.closeAgentViewers = (ms, keep) => {
                closes.push({ ms, inTx: db.getDb().inTransaction(), link: keep({ via: 'link', subject: null }), owner: keep({ via: 'owner', subject: null }) });
                return 0;
            };
            whep.closeAgentViewers = () => 0;
            try {
                const s = await make('unlisted');
                await sheet(s.id, 'private');
                const mine = closes.filter((c) => c.ms === s.ms);
                assert.ok(mine.length >= 1, 'the narrowing closed the stream\'s guests');
                assert.deepStrictEqual(mine.map((c) => c.inTx), mine.map(() => false), 'only after the sheet\'s transaction committed');
                assert.ok(mine.every((c) => !c.link && c.owner), 'the link\'s viewers go, the owner\'s stay');
                // A narrowing that fails after the stream's row was written rolls back with the sheet: nobody is closed.
                const p = await make('public');
                closes.length = 0;
                let failed = 0;
                privacy.queue = async (...a) => { if (!failed) { failed++; throw new Error('queue refused once'); } return await doors.queue(...a); };
                const put = await call('PUT', `/api/v1/agent-stream/${p.id}/share`, { as: ANN, body: { audience: 'link' }, headers: { 'sec-fetch-site': 'same-origin' } });
                await sharing._followed();
                assert.strictEqual(failed, 1, 'the narrowing failed after its write');
                assert.ok(put.status >= 400, `the sheet's write is refused (${put.status})`);
                assert.strictEqual(await visibilityOf(p), 'public', 'the stream is unchanged');
                assert.deepStrictEqual(closes.filter((c) => c.ms === p.ms && !c.link), [], 'and no viewer of the still-public stream was closed');
            } finally {
                broadcast.closeAgentViewers = doors.broadcast;
                whep.closeAgentViewers = doors.whep;
                privacy.queue = doors.queue;
            }
        });
        await check('readback-rollback: a readback that fails inside the sheet\'s write closes nobody; a narrowing that works closes after its commit', async () => {
            const broadcast = require('../server/streaming/broadcast-server');
            const whep = require('../server/streaming/whep-handler');
            const doors = { broadcast: broadcast.closeAgentViewers, whep: whep.closeAgentViewers, get: db.get };
            const closes = [];
            broadcast.closeAgentViewers = (ms, keep) => {
                closes.push({ ms, inTx: db.getDb().inTransaction(), link: keep({ via: 'link', subject: null }), owner: keep({ via: 'owner', subject: null }) });
                return 0;
            };
            whep.closeAgentViewers = () => 0;
            try {
                const p = await make('public');
                // The stream's row, written, cannot be read back once (service.update's getByManagedStreamId).
                let failed = 0;
                db.get = async (sql, params) => {
                    if (!failed && db.getDb().inTransaction() && /latest_step_status/.test(sql) && /WHERE ms\.id = \?\s*$/.test(sql)
                        && Array.isArray(params) && Number(params[0]) === p.ms) {
                        failed++;
                        throw new Error('readback refused once');
                    }
                    return await doors.get(sql, params);
                };
                const put = await call('PUT', `/api/v1/agent-stream/${p.id}/share`, { as: ANN, body: { audience: 'link' }, headers: { 'sec-fetch-site': 'same-origin' } });
                await sharing._followed();
                db.get = doors.get;
                assert.strictEqual(failed, 1, 'the readback failed after the row was written');
                assert.ok(put.status >= 400, `the sheet's write is refused (${put.status})`);
                assert.strictEqual(await visibilityOf(p), 'public', 'the stream rolled back to public');
                assert.deepStrictEqual(closes.filter((c) => c.ms === p.ms && !c.link), [], 'and no guest of the still-public stream was disconnected');
                // Saved again, it narrows: the guests go once the sheet committed, the owner stays.
                closes.length = 0;
                const again = await call('PUT', `/api/v1/agent-stream/${p.id}/share`, { as: ANN, body: { audience: 'link' }, headers: { 'sec-fetch-site': 'same-origin' } });
                await sharing._followed();
                assert.strictEqual(again.status, 200, JSON.stringify(again.data));
                assert.strictEqual(await visibilityOf(p), 'unlisted');
                const mine = closes.filter((c) => c.ms === p.ms);
                assert.ok(mine.length >= 1, 'the narrowing closed the stream\'s guests');
                assert.ok(mine.every((c) => !c.inTx), 'only after the sheet\'s transaction committed');
                assert.ok(mine.every((c) => !c.link && c.owner), 'the link\'s viewers go, the owner\'s stay');
            } finally {
                db.get = doors.get;
                broadcast.closeAgentViewers = doors.broadcast;
                whep.closeAgentViewers = doors.whep;
            }
        });
        await check('a refused Share sheet write changes nothing', async () => {
            const s = await make('unlisted');
            const put = await call('PUT', `/api/v1/agent-stream/${s.id}/share`, { as: BOB, body: { audience: 'private' }, headers: { 'sec-fetch-site': 'same-origin' } });
            assert.ok(put.status >= 400, `someone else's sheet is refused (${put.status})`);
            await sharing._followed();
            assert.strictEqual(await visibilityOf(s), 'unlisted');
            assert.strictEqual((await read(s, { k: s.k })).status, 200, 'the link still opens it');
        });
    } finally {
        server.close();
    }

    if (failures) { quiet(`${failures} agent share audience check(s) failed`); process.exit(1); }
    quiet('agent streams (a narrower Share sheet audience): ok');
    process.exit(0);
})().catch((e) => { quiet(e && e.stack || String(e)); process.exit(1); });
