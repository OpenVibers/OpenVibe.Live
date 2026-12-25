'use strict';
/**
 * Agent streams: a step clip of a private or unlisted stream is its owner's to make (12-24; owner only, as main's #1927).
 *
 * A clip stays its maker's at any visibility, so somebody let in by a share or a link must not make one: it would
 * outlast the share. Now:
 *
 *   - a guest of a private stream (the sharing system lets them watch) gets the missing-stream answer (404), and the
 *     page's read says can_clip: false; Media is never asked;
 *   - so is a visitor holding an unlisted stream's link;
 *   - the owner clips; staff who may watch do not (only the owner clips);
 *   - anyone signed in who watches a public stream still clips;
 *   - a stream made private while the step was being read is refused before Media is asked;
 *   - so is one made private while Media is asked how visible its recording is (the last read before the send);
 *   - a failed read of the stream right before the clip refuses too (5xx, no clip).
 *
 * Sign-in is stubbed with an x-test-user header (as agent-streams.test.js does); everything after that is production.
 *
 *   node test/agent-step-clip-owner.test.js
 */
const assert = require('assert');
const http = require('http');
const express = require('express');

process.env.NODE_ENV = 'test';
const quiet = console.log;
console.log = (...a) => { if (!/^\[/.test(String(a[0]))) quiet(...a); };
console.warn = () => {};
console.error = () => {};

const SID = {
    ann: 'usr_01JAB2C3D4E5F6G7H8J9K0SCA1',
    cat: 'usr_01JAB2C3D4E5F6G7H8J9K0SCC3',
    dan: 'usr_01JAB2C3D4E5F6G7H8J9K0SCD4',
    sue: 'usr_01JAB2C3D4E5F6G7H8J9K0SCS5',
};
// Ids of this file's own, so it runs beside the other agent-stream tests on one database.
const ANN = 9251;
const CAT = 9253;
const DAN = 9254;
const SUE = 9255;

let failures = 0;
async function check(name, fn) {
    try { await fn(); quiet('  ✓', name); }
    catch (e) { failures++; quiet('  ✗', name, '\n     ', (e.stack || String(e)).split('\n').slice(0, 8).join('\n      ')); }
}

(async () => {
    const db = require('../server/db/database');
    await db.initDb();
    const raw = db.getDb();
    const addUser = async (id, username, role, subject) => {
        await raw.prepare(
            `INSERT INTO users (id, username, display_name, email, password_hash, role) OVERRIDING SYSTEM VALUE
             VALUES (?, ?, ?, ?, 'x', ?) ON CONFLICT (id) DO NOTHING`).run(id, username, username, `${username}@x`, role);
        await raw.prepare("INSERT INTO linked_accounts (user_id, service, service_user_id, subject_id) VALUES (?, 'network', ?, ?) ON CONFLICT DO NOTHING")
            .run(id, String(id), subject);
    };
    await addUser(ANN, 'scann', 'streamer', SID.ann);
    await addUser(CAT, 'sccat', 'user', SID.cat);
    await addUser(DAN, 'scdan', 'user', SID.dan);
    await addUser(SUE, 'scsue', 'global_mod', SID.sue);

    const config = require('../server/config');
    config.baseUrl = 'https://openvibe.live';
    const sharing = require('../server/agent-streams/sharing');
    sharing._setNetwork({ json: async () => ({}) });
    // The sharing system's answer: cat and sue are guests of every private stream here, nobody else is.
    sharing.canView = async (ref, viewer) => [SID.cat, SID.sue].includes(viewer && viewer.subject && viewer.subject.id);
    const service = require('../server/agent-streams/service');
    const steps = require('../server/agent-streams/steps');
    const media = require('../server/media-client');
    const asked = [];
    media.createClip = async (args) => { asked.push(args); return { id: 900 + asked.length, status: 'queued' }; };
    media.updateVod = async () => ({});   // a switch to private narrows the recording on Media

    const users = {};
    for (const id of [ANN, CAT, DAN, SUE]) users[id] = await db.getUserById(id);

    let vod = Date.now() % 1000000000;
    const recorded = async (visibility) => {
        const row = await service.create({
            user: users[ANN],
            title: `A ${visibility} run`,
            task: { source: 'codes', ref: `tsk_${vod}`, title: 'Fix the build' },
            visibility,
        });
        const startedAt = new Date(Date.now() - 10 * 60 * 1000);
        await db.run('UPDATE agent_streams SET started_at = ?, state = ?, vod_id = ? WHERE managed_stream_id = ?',
            [startedAt, 'ended', String(vod++), row.managed_stream_id]);
        await db.run("INSERT INTO agent_stream_steps (managed_stream_id, at, title, status) VALUES (?, ?, 'Run the tests', 'failed')",
            [row.managed_stream_id, new Date(startedAt.getTime() + 60000)]);
        const step = await db.get('SELECT id FROM agent_stream_steps WHERE managed_stream_id = ?', [row.managed_stream_id]);
        return { row, step: step.id };
    };

    const app = express();
    app.use(express.json());
    app.use((req, res, next) => { req.user = users[req.get('x-test-user')] || null; next(); });
    app.use('/api/streams/agent', require('../server/agent-streams/routes'));
    const server = await new Promise((ok) => { const s = http.createServer(app).listen(0, '127.0.0.1', () => ok(s)); });
    const base = `http://127.0.0.1:${server.address().port}`;
    const call = async (method, url, { as, body } = {}) => {
        const res = await fetch(`${base}${url}`, {
            method,
            headers: { 'Content-Type': 'application/json', 'x-test-user': String(as || 0) },
            body: body === undefined ? undefined : JSON.stringify(body),
        });
        const text = await res.text();
        let data = {};
        try { data = text ? JSON.parse(text) : {}; } catch { data = { text }; }
        return { status: res.status, data };
    };
    const clip = (s, as, k) => call('POST', `/api/streams/agent/${s.row.public_id}/clips${k ? `?k=${encodeURIComponent(k)}` : ''}`, { as, body: { step_id: s.step } });

    try {
        const closed = await recorded('private');
        const link = await recorded('unlisted');
        const open = await recorded('public');

        await check('a guest of a private stream watches it but is refused a clip, and Media is never asked', async () => {
            const page = await call('GET', `/api/streams/agent/${closed.row.public_id}`, { as: CAT });
            assert.strictEqual(page.status, 200, JSON.stringify(page.data));
            assert.strictEqual(page.data.can_clip, false);
            const before = asked.length;
            const r = await clip(closed, CAT);
            assert.strictEqual(r.status, 404, JSON.stringify(r.data));
            assert.strictEqual(r.data.code, 'agent_stream_not_found');
            assert.strictEqual(asked.length, before, 'Media was not asked');
        });
        await check('a visitor with an unlisted stream\'s link is refused a clip', async () => {
            const page = await call('GET', `/api/streams/agent/${link.row.public_id}?k=${encodeURIComponent(link.row.unlisted_secret)}`, { as: DAN });
            assert.strictEqual(page.status, 200, JSON.stringify(page.data));
            assert.strictEqual(page.data.can_clip, false);
            const before = asked.length;
            const r = await clip(link, DAN, link.row.unlisted_secret);
            assert.strictEqual(r.status, 404, JSON.stringify(r.data));
            assert.strictEqual(r.data.code, 'agent_stream_not_found');
            assert.strictEqual(asked.length, before, 'Media was not asked');
        });
        await check('the owner clips a private and an unlisted stream', async () => {
            const page = await call('GET', `/api/streams/agent/${closed.row.public_id}`, { as: ANN });
            assert.strictEqual(page.data.can_clip, true);
            for (const s of [closed, link]) {
                const r = await clip(s, ANN);
                assert.strictEqual(r.status, 201, JSON.stringify(r.data));
                assert.strictEqual(asked[asked.length - 1].user_id, ANN);
                assert.strictEqual(asked[asked.length - 1].vod_id, (await service.getByManagedStreamId(s.row.managed_stream_id)).vod_id);
            }
        });
        await check('staff who may watch a private stream does not clip it (owner only)', async () => {
            const page = await call('GET', `/api/streams/agent/${closed.row.public_id}`, { as: SUE });
            assert.strictEqual(page.status, 200, JSON.stringify(page.data));
            assert.strictEqual(page.data.can_clip, false);
            const before = asked.length;
            const r = await clip(closed, SUE);
            assert.strictEqual(r.status, 404, JSON.stringify(r.data));
            assert.strictEqual(r.data.code, 'agent_stream_not_found');
            assert.strictEqual(asked.length, before, 'Media was not asked');
        });
        await check('a signed-in viewer of a public stream still clips it', async () => {
            const page = await call('GET', `/api/streams/agent/${open.row.public_id}`, { as: DAN });
            assert.strictEqual(page.data.can_clip, true);
            const r = await clip(open, DAN);
            assert.strictEqual(r.status, 201, JSON.stringify(r.data));
            assert.strictEqual(asked[asked.length - 1].user_id, DAN);
        });
        await check('a stream made private while the step was read is refused before Media is asked', async () => {
            const s = await recorded('public');
            const window = steps.clipWindow;
            steps.clipWindow = async (row, stepId) => {
                const out = await window(row, stepId);
                await service.setVisibility(await service.getByManagedStreamId(row.managed_stream_id), 'private');
                return out;
            };
            const before = asked.length;
            try {
                const r = await clip(s, DAN);
                assert.strictEqual(r.status, 404, JSON.stringify(r.data));
                assert.strictEqual(r.data.code, 'agent_stream_not_found');
                assert.strictEqual(asked.length, before, 'Media was not asked');
            } finally { steps.clipWindow = window; }
        });
        await check('a stream made private while Media was asked about its recording is refused before the clip is sent', async () => {
            const s = await recorded('public');
            const getVod = media.getVod;
            // Media answers slowly; the owner turns the stream private before it does.
            media.getVod = async (id) => {
                await service.setVisibility(await service.getByManagedStreamId(s.row.managed_stream_id), 'private');
                return { id: Number(id), visibility: 'public' };
            };
            const before = asked.length;
            try {
                const r = await clip(s, DAN);
                assert.strictEqual(r.status, 404, JSON.stringify(r.data));
                assert.strictEqual(r.data.code, 'agent_stream_not_found');
                assert.strictEqual(asked.length, before, 'Media was not asked for the clip');
            } finally { media.getVod = getVod; }
        });
        await check('a failed read of the stream right before the clip refuses, and no clip is made', async () => {
            const s = await recorded('public');
            const read = service.getByManagedStreamId;
            service.getByManagedStreamId = async () => { throw new Error('connection reset'); };
            const before = asked.length;
            try {
                const r = await clip(s, DAN);
                assert.ok(r.status >= 500, `answered ${r.status}`);
                assert.strictEqual(asked.length, before, 'Media was not asked');
            } finally { service.getByManagedStreamId = read; }
        });
    } finally {
        server.close();
    }

    if (failures) { quiet(`${failures} agent step clip check(s) failed`); process.exit(1); }
    quiet('agent streams (step clips follow the owner): ok');
    process.exit(0);
})().catch((e) => { quiet(e && e.stack || String(e)); process.exit(1); });
