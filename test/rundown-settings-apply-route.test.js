'use strict';
/**
 * "Apply to all my episodes" through the route (My Rundown): PUT /api/rundown/settings {apply: true} moves the
 * streamer's live episodes in the sharing system, found by the owner's Network subject (linked_accounts), not by a
 * field sign-in never sets. An account with no subject gets an error and nothing changes, never "Applied to 0".
 */
const assert = require('assert');
const http = require('http');
const express = require('express');
const db = require('../server/db/database');

(async () => {
    await db.initDb();
    // Sign-in stand-in: the user row with what sign-in attaches (subject_id), nothing else.
    const auth = require('../server/auth/auth');
    auth.requireAuth = async (req, res, next) => {
        const id = Number(req.headers['x-test-user']);
        const user = id ? await db.getUserById(id) : null;
        if (!user) return res.status(401).json({ error: 'Sign in' });
        const link = await db.get("SELECT subject_id FROM linked_accounts WHERE service = 'network' AND user_id = ?", [id]);
        req.user = { ...user, ...(link && link.subject_id ? { subject_id: link.subject_id } : {}) };
        next();
    };
    const sharing = require('../server/rundown/sharing');
    const settings = require('../server/rundown/settings');

    const mk = async (username, subject, n) => {
        await db.createUser({ username, email: `${username}@x`, password_hash: 'x', display_name: username, stream_key: username.padEnd(32, '0') });
        const id = Number((await db.get('SELECT id FROM users WHERE username = ?', [username])).id);
        await db.ensureChannel(id);
        if (subject) await db.run("INSERT INTO linked_accounts (user_id,service,service_user_id,service_username,subject_id) VALUES (?,'network',?,?,?)", [id, String(n), username, subject]);
        return id;
    };
    const SUB_OWNER = 'usr_01J0000000000000000000APPY';
    const SUB_OTHER = 'usr_01J0000000000000000000APPZ';
    const SUB_OLD = 'usr_01J0000000000000000000APPX';
    const owner = await mk('applier', SUB_OWNER, 41);
    const other = await mk('bystander', SUB_OTHER, 42);
    const unlinked = await mk('unlinked', null, 0);
    const veteran = await mk('veteran', SUB_OLD, 43);
    const NOW = new Date().toISOString().slice(0, 19).replace('T', ' ');
    const episode = async (user, title, subject) => {
        const id = Number((await db.createStream({ user_id: user, title, category: 'Just Chatting', protocol: 'rtmp' })).lastInsertRowid);
        await db.run('UPDATE streams SET is_live = 0, started_at = ?, ended_at = ? WHERE id = ?', [NOW, NOW, id]);
        await db.run("INSERT INTO rundown_episodes (stream_id, user_id, title, aired_at, status) VALUES (?, ?, ?, ?, 'live')", [id, user, title, NOW]);
        if (subject) assert.strictEqual(await sharing.register(id, subject, 'public'), true);
        return id;
    };
    const mine = await episode(owner, 'Mine', SUB_OWNER);
    const theirs = await episode(other, 'Theirs', SUB_OTHER);
    const stray = await episode(unlinked, 'Unlinked', null);
    // Written up before the sharing system (no share row), then one with a row: the first must not stop the second.
    const before = await episode(veteran, 'Before sharing', null);
    const after = await episode(veteran, 'After sharing', SUB_OLD);
    const aud = async (id) => { const r = await db.get("SELECT audience FROM shares WHERE service = 'live' AND kind = 'rundown-episode' AND resource_id = ?", [String(id)]); return r ? r.audience : null; };

    const app = express();
    app.use(express.json());
    app.use('/api/rundown', require('../server/rundown/routes'));
    const server = await new Promise((ok) => { const s = http.createServer(app).listen(0, '127.0.0.1', () => ok(s)); });
    const base = `http://127.0.0.1:${server.address().port}`;
    const put = async (user, body) => {
        const r = await fetch(`${base}/api/rundown/settings`, { method: 'PUT', headers: { 'content-type': 'application/json', 'x-test-user': String(user) }, body: JSON.stringify(body) });
        return { status: r.status, body: await r.json() };
    };
    try {
        // The owner, one live public episode: Only me reaches it.
        const done = await put(owner, { default_audience: 'private', apply: true });
        assert.strictEqual(done.status, 200, JSON.stringify(done.body));
        assert.strictEqual(done.body.applied, 1, 'the one live episode is applied');
        assert.strictEqual(done.body.default_audience, 'private');
        assert.strictEqual(await aud(mine), 'private', 'its share row reads Only me');
        assert.strictEqual(await aud(theirs), 'public', 'somebody else’s episode is untouched');

        // The same request again: the same answer, nothing else moves.
        const again = await put(owner, { default_audience: 'private', apply: true });
        assert.strictEqual(again.status, 200);
        assert.strictEqual(again.body.applied, 1);
        assert.strictEqual(await aud(mine), 'private');

        // Specific people is a per-episode choice: refused before anything is saved.
        const people = await put(owner, { default_audience: 'people', apply: true });
        assert.strictEqual(people.status, 400);
        assert.strictEqual(await settings.defaultAudience(owner), 'private', 'the default is not changed by a refused apply');
        assert.strictEqual(await aud(mine), 'private');

        // No Network subject: an error, not "Applied to 0", and the default stays as it was.
        const none = await put(unlinked, { default_audience: 'private', apply: true });
        assert.strictEqual(none.status, 409, JSON.stringify(none.body));
        assert.ok(none.body.error && none.body.applied === undefined, 'no count is claimed');
        assert.strictEqual(await settings.defaultAudience(unlinked), 'public', 'nothing saved');
        assert.strictEqual(await aud(stray), null);

        // The default alone (no apply) still saves for an account without a subject.
        const plain = await put(unlinked, { default_audience: 'link' });
        assert.strictEqual(plain.status, 200);
        assert.strictEqual(plain.body.applied, 0);
        assert.strictEqual(await settings.defaultAudience(unlinked), 'link');

        // The subject lookup failing is an error too, never a count of 0.
        const identity = require('../server/auth/identity-sync');
        const real = identity.subjectOf;
        identity.subjectOf = async () => { throw new Error('lookup down'); };
        const quiet = console.error; console.error = () => {};
        try {
            const down = await put(owner, { default_audience: 'public', apply: true });
            assert.strictEqual(down.status, 500);
            assert.strictEqual(await settings.defaultAudience(owner), 'private', 'nothing saved when the lookup fails');
            assert.strictEqual(await aud(mine), 'private');
        } finally { identity.subjectOf = real; console.error = quiet; }

        // An episode born before the sharing system is registered with the audience, and the rest still move.
        const vet = await put(veteran, { default_audience: 'private', apply: true });
        assert.strictEqual(vet.status, 200, JSON.stringify(vet.body));
        assert.strictEqual(vet.body.applied, 2);
        assert.strictEqual(await aud(before), 'private', 'the episode with no share row now has one, Only me');
        assert.strictEqual(await aud(after), 'private');
        assert.strictEqual(await aud(mine), 'private', 'another streamer’s apply leaves this one alone');

        // Back to Everyone from the same sheet.
        const back = await put(owner, { default_audience: 'public', apply: true });
        assert.strictEqual(back.status, 200);
        assert.strictEqual(back.body.applied, 1);
        assert.strictEqual(await aud(mine), 'public');
        console.log('\nall passed');
    } finally { server.close(); }
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
