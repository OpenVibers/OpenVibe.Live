/**
 * VOD and clip comments are OpenVibe.Community threads (roadmap Wave 5). /api/comments keeps its
 * paths and response shapes but is an adapter (server/comments-client.js): the thread of
 * { service: 'live', type, id } is resolved once with Live's service token and remembered; people
 * read, comment and edit as their Network subject (X-OV-Subject); deletes go as the author, as
 * staff (X-OV-Staff) or, for the item's owners, as Live itself; deleting a VOD hides its thread; a
 * Community outage is a 503 "comments are unavailable", never an empty list; and Live's own
 * comments table is neither read nor written.
 *
 * The real routers run on the test database with Media stubbed, Community replaced by
 * test/community-stub.js and sign-in stubbed by an `x-test-user` header.
 *
 *   node test/comments-community.test.js
 */
'use strict';
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const http = require('http');

process.env.NODE_ENV = 'test';
process.env.OV_COMMUNITY_URL = 'https://openvibe.community';
const quiet = console.log;
console.log = (...a) => { if (!/^\[/.test(String(a[0]))) quiet(...a); };
console.warn = () => {};

const SUB = (c) => `usr_01JAB2C3D4E5F6G7H8J9K0MNP${c}`;

let failures = 0;
async function check(name, fn) {
    try { await fn(); quiet('  ✓', name); }
    catch (e) { failures++; quiet('  ✗', name, '\n     ', e.stack.split('\n').slice(0, 3).join('\n      ')); }
}

(async () => {
    const db = require('../server/db/database');
    await db.initDb();
    const raw = db.getDb();

    const auth = require('../server/auth/auth');
    const signIn = async (req) => {
        const id = Number(req.headers['x-test-user'] || 0);
        const u = id ? await db.getUserById(id) : null;
        if (u) { req.user = u; req.authSource = 'network'; }
        return u;
    };
    auth.requireAuth = async (req, res, next) => ((await signIn(req)) ? next() : res.status(401).json({ error: 'Authentication required' }));
    auth.optionalAuth = async (req, res, next) => { await signIn(req); next(); };

    const notify = require('../server/utils/notify');
    const pushed = [];
    notify.pushNotification = (p) => { pushed.push(p); };
    const principal = require('../server/net/network-principal');
    principal.serviceHeaders = async () => ({ Authorization: 'Bearer test-service-token' });

    const addUser = async (id, username, role, subject) => {
        await raw.prepare(`INSERT INTO users (id, username, display_name, email, password_hash, role, profile_color, created_at) OVERRIDING SYSTEM VALUE
                     VALUES (?, ?, ?, ?, 'x', ?, '#123456', '2025-01-01 00:00:00')`).run(id, username, username.toUpperCase(), `${username}@x`, role);
        if (subject) await raw.prepare("INSERT INTO linked_accounts (user_id, service, service_user_id, subject_id) VALUES (?, 'network', ?, ?)").run(id, String(100 + id), subject);
    };
    await addUser(1, 'admin', 'admin', SUB('A'));
    await addUser(3, 'alice', 'streamer', SUB('B'));     // owns VOD 100 and the stream clip 200 came from
    await addUser(5, 'carol', 'user', SUB('C'));         // made clip 200
    await addUser(7, 'mallory', 'user', SUB('E'));       // nobody special
    await addUser(9, 'nolink', 'user', null);            // no Network subject on file
    await db.ensureChannel(3);
    const streamA = Number((await db.createStream({ user_id: 3, channel_id: (await db.getChannelByUserId(3)).id, title: 'A', protocol: 'webrtc' })).lastInsertRowid);

    // Live keeps no copy of the frozen `comments` table (OpenVibe.Community owns comments since roadmap
    // Wave 5): the migration does not create it, so no route could read or write it.
    const commentTable = await raw.prepare("SELECT COUNT(*) AS n FROM information_schema.tables WHERE table_name = 'comments'").get();

    const media = require('../server/media-client');
    const VODS = {
        100: { id: 100, user_id: 3, title: 'Public VOD', visibility: 'public', is_public: 1, status: 'ready' },
        101: { id: 101, user_id: 3, title: 'Private VOD', visibility: 'private', is_public: 0, status: 'ready' },
        102: { id: 102, user_id: 3, title: 'Unlisted VOD', visibility: 'unlisted', is_public: 0, status: 'ready' },
        103: { id: 103, user_id: 3, title: 'Later VOD', visibility: 'public', is_public: 1, status: 'ready' },
        104: { id: 104, user_id: 3, title: 'Empty VOD', visibility: 'public', is_public: 1, status: 'ready' },
        105: { id: 105, user_id: 3, title: 'Empty inline VOD', visibility: 'public', is_public: 1, status: 'ready' },
    };
    const CLIPS = { 200: { id: 200, user_id: 5, stream_id: streamA, title: 'Public clip', visibility: 'public', is_public: 1, status: 'ready' } };
    const missing = (what) => new media.MediaApiError(`${what} not found`, 404, { error: `${what} not found` });
    media.getVod = async (id) => { const v = VODS[Number(id)]; if (!v) throw missing('VOD'); return { ...v }; };
    media.getClip = async (id) => { const c = CLIPS[Number(id)]; if (!c) throw missing('Clip'); return { ...c }; };
    media.listClips = async () => ({ clips: [] });
    media.deleteVod = async (id) => { delete VODS[Number(id)]; return {}; };

    const express = require('express');
    const app = express();
    app.use(express.json());
    app.use('/api/vods', require('../server/media-proxy/vods'));
    app.use('/api/clips', require('../server/media-proxy/clips'));
    app.use('/api/comments', require('../server/media-proxy/comments'));
    const commentsClient = require('../server/comments-client');
    const server = http.createServer(app).listen(0);

    function call(method, p, user, body) {
        return new Promise((resolve, reject) => {
            const data = body ? JSON.stringify(body) : null;
            const headers = { 'content-type': 'application/json' };
            if (user) headers['x-test-user'] = String(user);
            const req = http.request({ port: server.address().port, path: p, method, headers }, (res) => {
                let text = '';
                res.on('data', (c) => { text += c; });
                res.on('end', () => { let json = null; try { json = JSON.parse(text); } catch { /* */ } resolve({ status: res.statusCode, json, text }); });
            });
            req.on('error', reject);
            if (data) req.write(data);
            req.end();
        });
    }

    if (!server.listening) await new Promise((r) => server.once('listening', r));
    const stub = await (require('./community-stub').startCommunityStub({ people: { [SUB('Z')]: { username: 'zed', display_name: 'Zed from Community' } } }));
    process.env.OV_COMMUNITY_INTERNAL_URL = stub.url;
    const last = (method, re) => [...stub.calls].reverse().find((c) => c.method === method && re.test(c.path));
    let carolTop, aliceReply;

    await check('list: the thread of live/vod/<id> is resolved once (labelled, remembered), with a link to the same thread on Community', async () => {
        const r = await call('GET', '/api/comments/vod/100');
        assert.strictEqual(r.status, 200, r.text);
        assert.deepStrictEqual(r.json.comments, []);
        assert.strictEqual(r.json.total, 0);
        const resolve = last('POST', /^\/threads\/resolve$/);
        assert.deepStrictEqual(resolve.body, { ref: { service: 'live', type: 'vod', id: '100', label: 'Public VOD' } });
        assert.ok(resolve.auth, 'with Live\'s service token');
        assert.match(r.json.thread.id, /^cth_/);
        assert.strictEqual(r.json.thread.url, `https://openvibe.community/c/${r.json.thread.id}`);
        const n = stub.calls.filter((c) => c.path === '/threads/resolve').length;
        await call('GET', '/api/comments/vod/100', 5);
        assert.strictEqual(stub.calls.filter((c) => c.path === '/threads/resolve').length, n, 'remembered in comment_thread_refs');
        assert.strictEqual((await raw.prepare('SELECT COUNT(*) AS n FROM comment_thread_refs').get()).n, 1);
        assert.ok((await call('GET', '/api/comments/vod/102')).json.thread, 'unlisted items are linked too');
        assert.strictEqual((await call('GET', '/api/comments/vod/101', 3)).json.thread, undefined, 'private items never are');
        assert.strictEqual((await call('GET', '/api/comments/vod/101')).status, 404);
    });

    await check('empty comments: a stale thread reference resolves the actual empty thread, not a missing item', async () => {
        for (const [id, query] of [[104, ''], [105, '?inline=1']]) {
            await raw.prepare("INSERT INTO comment_thread_refs (content_type, content_id, thread_id, access_id) VALUES ('vod', ?, NULL, ?)").run(id, 'cth_' + String(id).padStart(22, '0'));
            const r = await call('GET', `/api/comments/vod/${id}${query}`);
            assert.strictEqual(r.status, 200, r.text);
            assert.deepStrictEqual(r.json.comments, []);
            assert.strictEqual(r.json.total, 0);
            if (query) assert.strictEqual(r.json.next_cursor, null);
            const ref = await raw.prepare("SELECT access_id FROM comment_thread_refs WHERE content_type = 'vod' AND content_id = ?").get(id);
            assert.strictEqual(ref.access_id, r.json.thread.id, 'the confirmed reference replaces the stale one');
            assert.strictEqual(stub.threads.filter((t) => t.ref.type === 'vod' && t.ref.id === String(id)).length, 1);
            const missing = await call('GET', `/api/comments/vod/999999${query}`, 7);
            const privateItem = await call('GET', `/api/comments/vod/101${query}`, 7);
            assert.strictEqual(missing.status, 404);
            assert.strictEqual(privateItem.status, 404);
            assert.strictEqual(privateItem.text, missing.text, 'private and missing items have identical bodies');
        }
    });

    await check('post: as the signed-in person\'s subject, the old response shape, notifications to the owner and the parent\'s author', async () => {
        const r = await call('POST', '/api/comments/vod/100', 5, { message: '  great stream  ' });
        assert.strictEqual(r.status, 201, r.text);
        assert.strictEqual(last('POST', /\/comments$/).subject, SUB('C'));
        assert.ok(last('POST', /\/comments$/).xff, 'the visitor\'s address rides along (Community limits per address)');
        carolTop = r.json.comment;
        for (const [k, v] of Object.entries({ content_type: 'vod', content_id: 100, user_id: 5, username: 'carol', display_name: 'CAROL', profile_color: '#123456', role: 'user', message: 'great stream', parent_id: null, is_deleted: 0, can_edit: true, can_delete: true })) {
            assert.deepStrictEqual(carolTop[k], v, k);
        }
        assert.strictEqual(carolTop.updated_at, carolTop.created_at, 'not edited');
        assert.deepStrictEqual(pushed.map((p) => [p.user_id, p.type]), [[3, 'CONTENT_COMMENT']]);

        const reply = await call('POST', '/api/comments/vod/100', 3, { message: 'thanks!', parent_id: carolTop.id });
        assert.strictEqual(reply.status, 201, reply.text);
        aliceReply = reply.json.comment;
        assert.strictEqual(aliceReply.parent_id, carolTop.id);
        assert.deepStrictEqual(pushed.slice(1).map((p) => [p.user_id, p.type]), [[5, 'CONTENT_REPLY']], 'the parent\'s author, found by subject');

        assert.strictEqual((await call('POST', '/api/comments/vod/100', null, { message: 'anon' })).status, 401, 'signed in only, as before');
        assert.strictEqual((await call('POST', '/api/comments/vod/100', 9, { message: 'no subject' })).status, 409);
        assert.strictEqual((await call('POST', '/api/comments/vod/100', 5, { message: 'x'.repeat(2001) })).status, 400);
        assert.strictEqual((await call('POST', '/api/comments/vod/100', 5, { message: '   ' })).status, 400);
        const clipComment = (await call('POST', '/api/comments/clip/200', 5, { message: 'on the clip' })).json.comment;
        const cross = await call('POST', '/api/comments/vod/100', 5, { message: 'cross', parent_id: clipComment.id });
        assert.strictEqual(cross.status, 400, 'a parent from another thread');
        assert.strictEqual((await call('POST', '/api/comments/vod/101', 7, { message: 'hi' })).status, 404);
    });

    await check('list: newest first, replies nested, total, people who only use Community, edits marked, limit/offset', async () => {
        const vodThread = stub.threads.find((t) => t.ref.type === 'vod' && t.ref.id === '100');
        stub.comments.push({ id: stub.comments.length + 1, thread_id: vodThread.id, parent_id: null, author: SUB('Z'), message: 'said on Community', created_at: '2026-09-02T00:00:00.000Z', edited_at: null, deleted_at: null });
        const r = await call('GET', '/api/comments/vod/100', 5);
        assert.strictEqual(r.status, 200, r.text);
        assert.strictEqual(r.json.total, 3);
        assert.deepStrictEqual(r.json.comments.map((c) => c.message), ['said on Community', 'great stream']);
        const zed = r.json.comments[0];
        assert.deepStrictEqual([zed.user_id, zed.username, zed.display_name, zed.subject, zed.can_edit, zed.can_delete], [null, 'zed', 'Zed from Community', SUB('Z'), false, false]);
        assert.deepStrictEqual(r.json.comments[1].replies.map((c) => [c.message, c.username, c.can_delete]), [['thanks!', 'alice', false]]);
        const asOwner = (await call('GET', '/api/comments/vod/100', 3)).json;
        assert.ok(asOwner.comments.every((c) => c.can_delete), 'the VOD\'s owner may delete any comment on it');
        assert.ok(!asOwner.comments[0].can_edit, 'but edit only their own');
        assert.strictEqual(last('GET', /^\/threads\/cth_[^/]+$/).subject, SUB('B'), 'read as the viewer, by the thread\'s access id (C-14)');
        const page = (await call('GET', '/api/comments/vod/100?limit=1&offset=1')).json;
        assert.deepStrictEqual(page.comments.map((c) => c.message), ['great stream']);
        const oldest = (await call('GET', '/api/comments/vod/100?sort=old')).json;
        assert.deepStrictEqual(oldest.comments.map((c) => c.message), ['great stream', 'said on Community']);
        const inline = await call('GET', '/api/comments/vod/100?inline=1&sort=top', 3);
        assert.strictEqual(inline.status, 200, inline.text);
        assert.match(last('GET', /^\/threads\/cth_[^/]+$/).query, /sort=top/);
        assert.strictEqual(inline.json.comments.find((c) => c.id === carolTop.id).replies[0].message, 'thanks!');
        assert.strictEqual(inline.json.comments[0].can_delete, true, 'owner moderation survives the inline proxy');
        assert.ok(!r.text.includes('legacy local row'), 'Live\'s own table is not read');
    });

    await check('replies: /:commentId/replies answers for Live comments the caller may see', async () => {
        const r = await call('GET', `/api/comments/${carolTop.id}/replies`);
        assert.strictEqual(r.status, 200, r.text);
        assert.deepStrictEqual(r.json.replies.map((c) => c.message), ['thanks!']);
        assert.deepStrictEqual((await call('GET', `/api/comments/${aliceReply.id}/replies`)).json.replies, []);
        assert.strictEqual((await call('GET', '/api/comments/424242/replies')).status, 404);
    });

    await check('a VOD picture uploads through Live, then appears in its Community comment and Live read', async () => {
        const form = new FormData();
        form.set('file', new Blob([Buffer.from('picture bytes')], { type: 'image/png' }), 'look.png');
        const url = `http://127.0.0.1:${server.address().port}/api/comments/vod/100/attachments`;
        const response = await fetch(url, { method: 'POST', headers: { 'x-test-user': '5' }, body: form });
        const uploaded = await response.json();
        assert.strictEqual(response.status, 201, JSON.stringify(uploaded));
        const sent = last('POST', /^\/attachments$/);
        assert.deepStrictEqual(sent.body.ref, { service: 'live', type: 'vod', id: '100' });
        assert.strictEqual(sent.subject, SUB('C'));
        assert.strictEqual(sent.body.file.name, 'look.png');
        const added = await call('POST', '/api/comments/vod/100', 5, { message: 'A picture', attachments: [uploaded.attachment] });
        assert.strictEqual(added.status, 201, added.text);
        assert.deepStrictEqual(added.json.comment.attachments, [uploaded.attachment]);
        const read = await call('GET', '/api/comments/vod/100');
        assert.deepStrictEqual(read.json.comments.find((c) => c.id === added.json.comment.id).attachments, [uploaded.attachment]);
        const other = await fetch(`http://127.0.0.1:${server.address().port}/api/comments/vod/101/attachments`,
            { method: 'POST', headers: { 'x-test-user': '5' }, body: form });
        assert.strictEqual(other.status, 404, 'a non-owner cannot upload to a private VOD');
        assert.strictEqual((await call('POST', '/api/comments/vod/100', 5, { message: 'Too many', attachments: Array(5).fill(uploaded.attachment) })).status, 400);
        // A picture alone is a comment (the owner, 11-12); nothing at all is still refused.
        const quiet = await call('POST', '/api/comments/vod/100', 5, { message: '', attachments: [uploaded.attachment] });
        assert.strictEqual(quiet.status, 201, quiet.text);
        assert.strictEqual(last('POST', /\/comments$/).body.message, '', 'Community gets the picture with no words');
        const bare = await call('POST', '/api/comments/vod/100', 5, { message: '  ' });
        assert.strictEqual(bare.status, 400);
        assert.match(bare.json.error, /Write something or attach a picture/);
    });

    await check('edit: the author only (as their subject); edits show as edited', async () => {
        assert.strictEqual((await call('PUT', `/api/comments/${carolTop.id}`, 7, { message: 'hijack' })).status, 403);
        assert.strictEqual((await call('PUT', `/api/comments/${carolTop.id}`, 1, { message: 'staff rewrite' })).status, 403, 'staff delete, they do not rewrite');
        assert.strictEqual((await call('PUT', `/api/comments/${carolTop.id}`, 5, { message: '' })).status, 400);
        const ok = await call('PUT', `/api/comments/${carolTop.id}`, 5, { message: 'great stream!!' });
        assert.strictEqual(ok.status, 200, ok.text);
        assert.deepStrictEqual(ok.json, { message: 'Comment updated' });
        assert.strictEqual(last('PATCH', /^\/\d+$/).subject, SUB('C'));
        const c = (await call('GET', '/api/comments/vod/100')).json.comments.find((x) => x.id === carolTop.id);
        assert.strictEqual(c.message, 'great stream!!');
        assert.ok(c.edited_at && c.updated_at !== c.created_at, 'the SPA shows "(edited)"');
    });

    await check('delete: strangers 403; the author as themselves; staff vouched as staff; the item\'s owners through Live itself', async () => {
        assert.strictEqual((await call('DELETE', `/api/comments/${carolTop.id}`, 7)).status, 403);
        const extra = (await call('POST', '/api/comments/vod/100', 7, { message: 'mallory was here' })).json.comment;
        const gone = await call('DELETE', `/api/comments/${extra.id}`, 7);
        assert.strictEqual(gone.status, 200);
        let d = last('DELETE', /^\/\d+$/);
        assert.deepStrictEqual([d.subject, d.staff], [SUB('E'), false]);
        // Undo (plan §U.2): its author's delete answers how; only its author brings it back, through Live.
        assert.strictEqual(gone.json.undo.restore, `/api/comments/${extra.id}/restore`);
        assert.strictEqual((await call('POST', `/api/comments/${extra.id}/restore`, 3)).status, 403, 'not the author');
        const back = await call('POST', `/api/comments/${extra.id}/restore`, 7);
        assert.strictEqual(back.status, 200, JSON.stringify(back.json));
        assert.strictEqual(back.json.comment.message, 'mallory was here');
        assert.strictEqual(last('POST', /^\/\d+\/restore$/).subject, SUB('E'), 'as the person');
        assert.strictEqual((await call('DELETE', `/api/comments/${extra.id}`, 7)).status, 200, 'deleted again');
        const byStaff = (await call('POST', '/api/comments/vod/100', 7, { message: 'staff will remove this' })).json.comment;
        assert.strictEqual((await call('DELETE', `/api/comments/${byStaff.id}`, 1)).status, 200);
        d = last('DELETE', /^\/\d+$/);
        assert.deepStrictEqual([d.subject, d.staff], [SUB('A'), true]);
        const onClip = (await call('POST', '/api/comments/clip/200', 7, { message: 'rude clip comment' })).json.comment;
        assert.strictEqual((await call('DELETE', `/api/comments/${onClip.id}`, 3)).status, 200, 'the streamer the clip was cut from');
        d = last('DELETE', /^\/\d+$/);
        assert.deepStrictEqual([d.subject, d.staff], [null, false], 'Live moderates as itself');
        // A top-level comment with replies stays as a tombstone.
        assert.strictEqual((await call('DELETE', `/api/comments/${carolTop.id}`, 3)).status, 200);
        const list = (await call('GET', '/api/comments/vod/100')).json;
        const tomb = list.comments.find((c) => c.id === carolTop.id);
        assert.deepStrictEqual([tomb.deleted, tomb.is_deleted, tomb.message, tomb.username, tomb.can_delete], [true, 1, '', null, false]);
        assert.deepStrictEqual(tomb.replies.map((c) => c.message), ['thanks!']);
        assert.strictEqual((await call('DELETE', `/api/comments/${carolTop.id}`, 3)).status, 404, 'gone');
    });

    await check('a thread Community\'s moderators hid is hidden on Live too, whoever asks', async () => {
        const t = stub.threads.find((x) => x.ref.type === 'clip' && x.ref.id === '200');
        t.visibility = 'hidden';
        const threadCount = stub.threads.length;
        for (const user of [null, 5]) {
            const r = await call('GET', '/api/comments/clip/200', user);
            assert.deepStrictEqual([r.status, r.json], [404, { error: 'Comments are hidden here', code: 'comments_hidden' }], `user ${user}`);
            assert.strictEqual((await call('GET', '/api/comments/clip/200?inline=1', user)).status, 404);
        }
        assert.strictEqual(stub.threads.length, threadCount, 'a hidden thread is not replaced by an empty one');
        t.visibility = 'public';
        assert.strictEqual((await call('GET', '/api/comments/clip/200')).status, 200);
    });

    await check('Community down: every route says comments are unavailable (503), never an empty list; VOD pages still load, fast', async () => {
        stub.down = true;
        const unavailable = { error: 'Comments are unavailable right now', code: 'comments_unavailable' };
        for (const [method, p, user, body] of [
            ['GET', '/api/comments/vod/100', null], ['GET', '/api/comments/vod/100', 5], ['POST', '/api/comments/vod/100', 5, { message: 'hello?' }],
            ['PUT', `/api/comments/${aliceReply.id}`, 3, { message: 'x' }], ['DELETE', `/api/comments/${aliceReply.id}`, 3], ['GET', `/api/comments/${aliceReply.id}/replies`, null],
        ]) {
            const r = await call(method, p, user, body);
            assert.deepStrictEqual([r.status, r.json], [503, unavailable], `${method} ${p}`);
        }
        const t0 = Date.now();
        const vod = await call('GET', '/api/vods/100');
        assert.strictEqual(vod.status, 200);
        assert.strictEqual(vod.json.vod.comment_count, null, 'unknown, not 0');
        const again = Date.now();
        assert.strictEqual((await call('GET', '/api/vods/100')).json.vod.comment_count, null);
        assert.ok(Date.now() - again < 1000 && again - t0 < 5000, 'no waiting on a Community that is down');
        stub.down = false;
    });

    await check('once Community names threads by access id for services (C-14), resolve, comment, reply and hide still work', async () => {
        // A parent on a thread resolved before the switch (VOD 100's, remembered with its numeric id).
        const before = await call('POST', '/api/comments/vod/100', 3, { message: 'said before the switch' });
        assert.strictEqual(before.status, 201, before.text);
        stub.serviceIds = 'access';
        try {
            // A thread resolved now has no numeric id: comment_thread_refs keeps the access id only.
            const fresh = await call('POST', '/api/comments/vod/103', 3, { message: 'first comment on a later VOD' });
            assert.strictEqual(fresh.status, 201, fresh.text);
            const row = await raw.prepare("SELECT thread_id, access_id FROM comment_thread_refs WHERE content_type = 'vod' AND content_id = 103").get();
            assert.strictEqual(row.thread_id, null, 'no numeric id to keep');
            assert.ok(/^cth_/.test(row.access_id));
            const reply = await call('POST', '/api/comments/vod/103', 5, { message: 'reply under the access id', parent_id: fresh.json.comment.id });
            assert.strictEqual(reply.status, 201, `reply on the new thread: ${reply.text}`);
            // A thread resolved before the switch: Community now names it by access id, and the reply still matches.
            const old = await call('POST', '/api/comments/vod/100', 5, { message: 'reply on an older thread', parent_id: before.json.comment.id });
            assert.strictEqual(old.status, 201, `reply on the older thread: ${old.text}`);
            // A parent in another thread is still refused.
            const cross = await call('POST', '/api/comments/vod/103', 5, { message: 'cross', parent_id: before.json.comment.id });
            assert.strictEqual(cross.status, 400, cross.text);
            // Every call Live made addresses the thread by its access id.
            const sent = stub.calls.filter((c) => /^\/threads\/[^/]+\/comments$/.test(c.path)).slice(-3).map((c) => c.path.split('/')[2]);
            assert.ok(sent.every((id) => /^cth_/.test(decodeURIComponent(id))), sent.join(','));
        } finally {
            stub.serviceIds = 'numeric';
        }
    });

    await check('deleting a VOD hides its Community thread', async () => {
        const r = await call('DELETE', '/api/vods/100', 3);
        assert.strictEqual(r.status, 200, r.text);
        await commentsClient.hideThreadOf('none', 0);   // the queue: wait for the background hide
        const t = stub.threads.find((x) => x.ref.type === 'vod' && x.ref.id === '100');
        assert.strictEqual(t.visibility, 'hidden');
        const put = last('PUT', /\/visibility$/);
        assert.deepStrictEqual([put.subject, put.body], [null, { visibility: 'hidden' }]);
    });

    await check('Live\'s own comments table was neither read nor written', async () => {
        assert.strictEqual(commentTable.n, 0, 'Live keeps no copy of the frozen comments table');
    });

    server.close();
    await stub.close();
    if (failures) { quiet(`\n${failures} check(s) failed`); process.exit(1); }
    quiet('comments on Community: all checks passed');
    process.exit(0);
})().catch((err) => { quiet(err); process.exit(1); });
