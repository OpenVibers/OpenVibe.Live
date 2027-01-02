'use strict';
/**
 * The after-show report carries its four audiences on its own page: the report answer says who may see it
 * (`mine`, `audience`, `audience_chip`) exactly as this read decided it — Everyone, Anyone with the link,
 * Specific people (the named person reads it, an anon and another signed-in person do not), Only me — the
 * owner's first read registers the share row the Share sheet changes (even with no Rundown episode yet, and
 * the sheet then describes the report), and the page draws the owner's "Who sees it" box with the sheet's
 * button, or the chip for a reader let in by link or name.
 */
const assert = require('assert');
const http = require('http');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const express = require('express');
const db = require('../server/db/database');

(async () => {
    await db.initDb();
    const visibility = require('../server/rundown/visibility');
    const sharing = require('../server/rundown/sharing');
    const recap = require('../server/recap/recap');
    // The stored report itself is not under test: stand-ins answer for any stream the gate lets through,
    // as in test/recap-audience.test.js.
    recap.storedRecap = async (id) => ({
        id: Number(id), json: 'stand-in',
        report: { stream_id: id, stream: { id }, streamer: { id: 0 }, write: { headline: 'Headline' } },
    });
    recap.settledNow = async (_stored, rows) => ({ unchanged: true, rows });
    recap.listRecaps = async () => [];

    const SUB_OWNER = 'usr_01HQZX9K3M5N7P8R9T0V1W2XYZ';
    const SUB_WATCHER = 'usr_01HQZX9K3M5N7P8R9T0V1W2XZA';
    const mkUser = async (username, subject) => {
        await db.createUser({ username, email: `${username}@x`, password_hash: 'x', display_name: username, stream_key: username.padEnd(32, '0') });
        const id = Number((await db.get('SELECT id FROM users WHERE username = ?', [username])).id);
        await db.run("INSERT INTO linked_accounts (user_id,service,service_user_id,service_username,subject_id) VALUES (?,'network',?, ?,?)",
            [id, String(id), username, subject]);
        return id;
    };
    const owner = await mkUser('recapowner', SUB_OWNER);
    const watcher = await mkUser('recapwatcher', SUB_WATCHER);
    const other = await mkUser('recapother', 'usr_01HQZX9K3M5N7P8R9T0V1W2XZB');

    const mkStream = async (title) => {
        const id = Number((await db.createStream({ user_id: owner, title, category: 'Just Chatting', protocol: 'rtmp' })).lastInsertRowid);
        await db.run("UPDATE streams SET is_live = 0, duration_seconds = 7200 WHERE id = ?", [id]);
        return id;
    };

    // A report shared with named people: the watcher is on the list, nobody else is.
    const peopleId = await mkStream('People one');
    await db.run("INSERT INTO shares (service, kind, resource_id, owner_subject, audience) VALUES ('live', 'rundown-episode', ?, ?::jsonb, 'people')",
        [String(peopleId), JSON.stringify({ type: 'user', id: SUB_OWNER })]);
    await db.run("INSERT INTO share_members (service, kind, resource_id, subject, role, added_by, added_at) VALUES ('live', 'rundown-episode', ?, ?::jsonb, 'viewer', ?::jsonb, NOW())",
        [String(peopleId), JSON.stringify({ type: 'user', id: SUB_WATCHER }), JSON.stringify({ type: 'user', id: SUB_OWNER })]);
    await visibility.noteVodVisibility(peopleId, 'public');

    // A report with no share row and no Rundown episode: only the stored report's headline exists.
    const bareId = await mkStream('Bare one');
    await visibility.noteVodVisibility(bareId, 'public');
    await db.run('INSERT INTO stream_recaps (stream_id, user_id, json) VALUES (?, ?, ?)',
        [bareId, owner, JSON.stringify({ write: { headline: 'Bare headline' } })]);

    // A report for Everyone: a stranger's copy may be kept by caches, the streamer's never (review of a1b7ec59, C1).
    const publicId = await mkStream('Public one');
    await visibility.noteVodVisibility(publicId, 'public');

    require('../server/media-client').listVods = async () => ({ vods: [
        { id: peopleId + 9000, user_id: owner, stream_id: peopleId, visibility: 'public', status: 'ready' },
        { id: bareId + 9000, user_id: owner, stream_id: bareId, visibility: 'public', status: 'ready' },
        { id: publicId + 9000, user_id: owner, stream_id: publicId, visibility: 'public', status: 'ready' },
    ] });

    const app = express();
    // The test's sign-in: who the fetch says it is (the routes' own optionalAuth leaves it be without a token).
    app.use((req, res, next) => { const id = Number(req.headers['x-test-user']); if (id) req.user = { id }; next(); });
    app.use('/api/recap', require('../server/recap/routes'));
    const server = await new Promise((ok) => { const s = http.createServer(app).listen(0, '127.0.0.1', () => ok(s)); });
    const base = `http://127.0.0.1:${server.address().port}`;
    const get = async (id, userId) => {
        const res = await fetch(`${base}/api/recap/${id}`, userId ? { headers: { 'x-test-user': String(userId) } } : {});
        return { status: res.status, cache: res.headers.get('cache-control'), body: await res.json().catch(() => ({})) };
    };
    try {
        const own = await get(peopleId, owner);
        assert.strictEqual(own.status, 200, 'the streamer reads their named-people report');
        assert.strictEqual(own.body.mine, true, 'the answer says it is the streamer\'s');
        assert.strictEqual(own.body.audience, 'people', 'the answer says who may see it');
        assert.strictEqual(own.body.audience_chip, 'Specific people', 'in plain words');
        assert.strictEqual(own.body.following_vod, false, 'the recording is not stricter');

        const named = await get(peopleId, watcher);
        assert.strictEqual(named.status, 200, 'a named person reads it');
        assert.strictEqual(named.body.mine, false, 'for them it is not theirs');
        assert.strictEqual(named.body.audience, 'people', 'and the answer still says who may see it');

        assert.strictEqual((await get(peopleId, null)).status, 404, 'an anon does not');
        assert.strictEqual((await get(peopleId, other)).status, 404, 'nor a signed-in person not on the list');

        // No share row yet: the owner's read registers it (audience unchanged), so the Share sheet has a row.
        assert.strictEqual(await sharing.audienceOf(bareId), null, 'no share row before the owner reads it');
        const bare = await get(bareId, owner);
        assert.strictEqual(bare.status, 200, 'the streamer reads the bare report');
        assert.strictEqual(bare.body.mine, true, 'theirs, said');
        assert.strictEqual(bare.body.audience, 'public', 'Everyone until the streamer chooses otherwise');
        assert.strictEqual(bare.body.audience_chip, null, 'no chip for Everyone');
        assert.strictEqual(await sharing.audienceOf(bareId), 'public', 'registered with the audience it already had');
        const described = await sharing.describe({ kind: 'rundown-episode', id: bareId });
        assert.strictEqual(described.title, 'Bare headline', 'the sheet describes the report when there is no episode');
        assert.ok(String(described.link).endsWith(`/recap/${bareId}`), 'and links to the report page');

        // recap-owner-sees-audience::public-to-private. The streamer opens a public report, then saves Only me: their
        // first answer was personal (mine) and no cache may hold it, so the read after the change says Only me.
        const pubOwn = await get(publicId, owner);
        assert.strictEqual(pubOwn.status, 200, 'the streamer reads their public report');
        assert.strictEqual(pubOwn.body.mine, true, 'theirs');
        assert.strictEqual(pubOwn.body.audience, 'public', 'for Everyone');
        assert.strictEqual(pubOwn.cache, 'private, no-store', 'the streamer\'s answer is never cached, public report or not');
        const pubAnon = await get(publicId, null);
        assert.strictEqual(pubAnon.status, 200, 'a stranger reads the public report');
        assert.strictEqual(pubAnon.body.mine, false, 'not theirs');
        assert.strictEqual(pubAnon.body.audience, 'public', 'unchanged public: Everyone');
        assert.strictEqual(pubAnon.cache, 'public, max-age=120', 'and a stranger\'s copy of it may still be kept');
        const pubOther = await get(publicId, other);
        assert.strictEqual(pubOther.cache, 'public, max-age=120', 'another signed-in reader\'s answer is the stranger\'s one');
        await db.run("UPDATE shares SET audience = 'private' WHERE service = 'live' AND kind = 'rundown-episode' AND resource_id = ?", [String(publicId)]);
        const afterOwn = await get(publicId, owner);
        assert.strictEqual(afterOwn.body.audience, 'private', 'after the change the streamer reads Only me');
        assert.strictEqual(afterOwn.body.audience_chip, 'Only me', 'in plain words');
        assert.strictEqual(afterOwn.cache, 'private, no-store', 'still never cached');
        assert.strictEqual((await get(publicId, null)).status, 404, 'and a stranger no longer reads it');
    } finally {
        server.close();
    }

    // ── The page itself: the box for the streamer, the chip for a named reader, neither for Everyone ──
    const appJs = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'app.js'), 'utf8');
    const escFn = appJs.match(/^function esc\([\s\S]*?\n\}/m);
    assert.ok(escFn, 'app.js has esc()');
    const recapJs = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'recap.js'), 'utf8');
    const FIXTURE = (extra) => ({
        recap: {
            ai: false,
            write: { grade: 'B', headline: 'A night', summary: 'It went well.', tags: [] },
            stream: { id: 41, title: 'A night', started_at: '2026-12-20 20:00:00', duration_seconds: 3600, peak_viewers: 5 },
            streamer: { id: 9, username: 'ada', display_name: 'Ada' },
            viewers: { avg: 3, curve: [] },
            chat: { messages: 10, chatters: 2, top: [], busiest_at: null },
            love: { follows: 0, tips: 0 },
            clips: [], vod: null, takes: [],
        },
        more: [], ...extra,
    });
    const pageWith = (apiFn) => {
        const root = { innerHTML: '', querySelector: () => null };
        const listeners = {};
        const sandbox = {
            console, setTimeout, clearTimeout,
            location: { origin: 'http://live.test', pathname: '/recap/41' },
            document: {
                getElementById: (id) => (id === 'recap-root' ? root : null),
                addEventListener: (name, fn) => { listeners[name] = fn; },
            },
            currentUser: null,
            api: apiFn,
            handleLinkClick: () => false,
            videoHref: () => '/vod/1',
            timeAgo: () => '1 day ago',
            shareButtonHtml: () => '<button type="button" data-plain-share="1">Share</button>',
        };
        sandbox.window = sandbox;
        sandbox.globalThis = sandbox;
        vm.createContext(sandbox);
        vm.runInContext(`${escFn[0]}\nthis.__esc = esc;`, sandbox);
        sandbox.esc = sandbox.__esc;
        vm.runInContext(recapJs, sandbox);
        assert.strictEqual(typeof sandbox.loadRecapPage, 'function', 'recap.js loads');
        assert.strictEqual(typeof listeners['ov-share:change'], 'function', 'recap.js listens for Share sheet changes');
        return { root, sandbox, change: (detail) => listeners['ov-share:change']({ detail }) };
    };
    const renderWith = async (data) => {
        const page = pageWith(async () => data);
        await page.sandbox.loadRecapPage('41');
        return page.root.innerHTML;
    };

    const mineHtml = await renderWith(FIXTURE({ mine: true, audience: 'private', audience_chip: 'Only me' }));
    assert.match(mineHtml, /recap-own/, 'the streamer\'s box is drawn');
    assert.match(mineHtml, /Who sees it: <b>Only me<\/b>/, 'saying who sees it');
    assert.match(mineHtml, /data-ov-share-sheet[^>]*data-kind="rundown-episode"[^>]*data-id="41"/, 'Share is the audience sheet for this stream');
    assert.match(mineHtml, /Nobody else sees it\. Share changes who sees this report/, 'in plain words');

    const namedHtml = await renderWith(FIXTURE({ mine: false, audience: 'people', audience_chip: 'Specific people' }));
    assert.match(namedHtml, /recap-aud-chip/, 'a named reader sees the chip');
    assert.match(namedHtml, /Specific people/, 'saying who may see it');
    assert.doesNotMatch(namedHtml, /recap-own/, 'but not the streamer\'s box');
    assert.match(namedHtml, /data-plain-share="1"/, 'and the plain Share button');

    const publicHtml = await renderWith(FIXTURE({ mine: false, audience: 'public', audience_chip: null }));
    assert.doesNotMatch(publicHtml, /recap-aud-chip|recap-own/, 'Everyone needs neither chip nor box');

    // recap-owner-sees-audience::public-to-private, the page's half: after the sheet saves, the report is read past
    // the browser's copy (which said Everyone) and the box says the new setting.
    {
        const calls = [];
        let answer = FIXTURE({ mine: true, audience: 'public', audience_chip: null });
        const page = pageWith(async (url, opts) => { calls.push({ url, opts: opts || {} }); return answer; });
        await page.sandbox.loadRecapPage('41');
        assert.match(page.root.innerHTML, /Who sees it: <b>Everyone<\/b>/, 'the streamer first sees Everyone');
        assert.notStrictEqual(calls[0].opts.cache, 'reload', 'a plain visit may use the browser\'s copy');
        answer = FIXTURE({ mine: true, audience: 'private', audience_chip: 'Only me' });
        page.change({ kind: 'rundown-episode', id: 41, state: { audience: 'private' } });
        await new Promise((ok) => setImmediate(ok));
        assert.strictEqual(calls.length, 2, 'the change reads the report again');
        assert.strictEqual(calls[1].url, '/recap/41', 'this report');
        assert.strictEqual(calls[1].opts.cache, 'reload', 'past the browser\'s copy');
        assert.match(page.root.innerHTML, /Who sees it: <b>Only me<\/b>/, 'and says Only me');
        page.change({ kind: 'vod', id: 41 });
        await new Promise((ok) => setImmediate(ok));
        assert.strictEqual(calls.length, 2, 'another kind\'s change does not re-read the report');
    }

    // recap-owner-sees-audience::latest-save. Two saves (link, then people) start two reads; the first one answers
    // last, and must not put "Anyone with the link" back over "Specific people" (review of a1b7ec59, C2).
    const twoSaves = async ({ firstFails }) => {
        const pending = [];
        const page = pageWith((url, opts) => new Promise((ok, fail) => pending.push({ ok, fail, opts })));
        page.change({ kind: 'rundown-episode', id: 41, state: { audience: 'link' } });
        page.change({ kind: 'rundown-episode', id: 41, state: { audience: 'people' } });
        assert.strictEqual(pending.length, 2, 'each save reads the report');
        pending[1].ok(FIXTURE({ mine: true, audience: 'people', audience_chip: 'Specific people' }));
        await new Promise((ok) => setImmediate(ok));
        assert.match(page.root.innerHTML, /Who sees it: <b>Specific people<\/b>/, 'the latest save answers first');
        if (firstFails) pending[0].fail({ status: 503, message: 'try again' });
        else pending[0].ok(FIXTURE({ mine: true, audience: 'link', audience_chip: 'Anyone with the link' }));
        await new Promise((ok) => setImmediate(ok));
        return page.root.innerHTML;
    };
    const late = await twoSaves({ firstFails: false });
    assert.match(late, /Who sees it: <b>Specific people<\/b>/, 'the older read answering last changes nothing');
    assert.doesNotMatch(late, /Anyone with the link/, 'the older audience is not put back');
    const lateError = await twoSaves({ firstFails: true });
    assert.match(lateError, /Who sees it: <b>Specific people<\/b>/, 'nor does the older read failing last');
    assert.doesNotMatch(lateError, /No report for this stream/, 'no error is drawn over the latest answer');
    {
        // In order: link, then people, each answering before the next save: people.
        const page = pageWith(async () => FIXTURE({ mine: true, audience: 'link', audience_chip: 'Anyone with the link' }));
        page.change({ kind: 'rundown-episode', id: 41 });
        await new Promise((ok) => setImmediate(ok));
        assert.match(page.root.innerHTML, /Anyone with the link/, 'link first');
        page.sandbox.api = async () => FIXTURE({ mine: true, audience: 'people', audience_chip: 'Specific people' });
        page.change({ kind: 'rundown-episode', id: 41 });
        await new Promise((ok) => setImmediate(ok));
        assert.match(page.root.innerHTML, /Who sees it: <b>Specific people<\/b>/, 'in order: people');
    }

    console.log('recap owner audience: the report answer names its audience, the owner\'s read registers the share row, and the page shows the box or the chip');
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
