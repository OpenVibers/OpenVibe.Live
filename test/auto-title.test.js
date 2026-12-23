'use strict';
/**
 * Auto title (12-11; the owner: "replace this whole thing [Suggest] with an auto title AI feature … ingest all that and
 * come up with a title and refresh it every so often … historical titles … adjust your own prompt … when you first go
 * live … consider all your previous titles … the vibe or the style"): server/streaming/auto-title.js.
 *   - off until turned on; settings per slot (instructions, how often), clamped;
 *   - the start title: from past titles and the streamer's instructions, before anything happened;
 *   - then a title from what is happening now (speech, the camera, chat), never a reword, never over the streamer's
 *     fresh edit, never more often than chosen;
 *   - every title kept, the streamer's own too, and shown on the channel (public).
 */
const assert = require('assert');
const db = require('../server/db/database');
const auto = require('../server/streaming/auto-title');

(async () => {
    await db.initDb();
    await db.createUser({ username: 'titler', email: 'titler@x', password_hash: 'x', display_name: 'Titler', stream_key: 'titler'.padEnd(32, '0') });
    const uid = (await db.get('SELECT id FROM users WHERE username = ?', ['titler'])).id;
    const msId = (await db.createManagedStream({ user_id: uid, channel_id: null, slug: 'irl', title: 'Water Piping', description: '', category: 'IRL', protocol: 'webrtc', streaming_method: 'browser', stream_key: 'k'.repeat(32), is_nsfw: 0 })).lastInsertRowid;
    const past = (await db.run("INSERT INTO streams (user_id, managed_stream_id, title, is_live, started_at, ended_at, duration_seconds) VALUES (?, ?, 'kitchen cleaning w/ the goose', 0, '2026-12-10 10:00:00', '2026-12-10 12:00:00', 7200) RETURNING id", [uid, msId])).lastInsertRowid;
    void past;
    const started = new Date(Date.now() - 20 * 60000).toISOString().replace('T', ' ').slice(0, 19);
    const sid = (await db.run('INSERT INTO streams (user_id, managed_stream_id, title, is_live, started_at) VALUES (?, ?, ?, 1, ?) RETURNING id', [uid, msId, 'Water Piping', started])).lastInsertRowid;

    // Off until turned on; the settings are clamped.
    assert.strictEqual((await auto.settingsOf(msId)).enabled, false);
    assert.strictEqual(await auto.tick({}), 0, 'nothing runs while off');
    const saved = await auto.saveSettings(msId, uid, { enabled: true, instructions: '  lowercase, always mention the goose  ', every_minutes: 1 });
    assert.deepStrictEqual([saved.enabled, saved.instructions, saved.every_minutes], [true, 'lowercase, always mention the goose', 3]);

    // The start: past titles and the instructions, nothing from the stream yet.
    const asked = [];
    const llm = (title) => ({ complete: async (o) => { asked.push(o); return { json: { title } }; } });
    const stream = () => db.get('SELECT id, user_id, managed_stream_id, title, category, started_at FROM streams WHERE id = ?', [sid]);
    assert.strictEqual(await auto.runFor(await stream(), { llm: llm('fixing the pipes w/ the goose'), wordFilter: null }), 'start');
    assert.ok(/just starting/.test(asked[0].system), 'the start prompt');
    assert.ok(/kitchen cleaning w\/ the goose/.test(asked[0].user), "the streamer's past titles are the style");
    assert.ok(/always mention the goose/.test(asked[0].user), 'their own instructions');
    assert.strictEqual(asked[0].ownerUserId, uid, "on the streamer's own AI budget");
    assert.strictEqual((await stream()).title, 'fixing the pipes w/ the goose', 'the live title');
    assert.strictEqual((await db.getManagedStreamById(msId)).title, 'fixing the pipes w/ the goose', "and the slot's");
    assert.strictEqual(await auto.runFor(await stream(), { llm: llm('x'), wordFilter: null }), 'not-due', 'not again before its interval');

    // Then from what is happening now; a reword is no change.
    await db.run('UPDATE stream_auto_title SET last_run_at = ? WHERE managed_stream_id = ?', ['2026-01-01 00:00:00', msId]);
    const now = { speech: 'ok the leak is under the sink, grab the wrench', picture: 'A man under a kitchen sink with a wrench', sounds: 'water', chat: 'lol the goose', any: true };
    asked.length = 0;
    assert.strictEqual(await auto.runFor(await stream(), { llm: llm('Fixing the pipes with the goose'), wordFilter: null, now, styles: [] }), 'same', 'a reword of the title is no change');
    assert.ok(/under the sink/.test(asked[0].user) && /kitchen sink with a wrench/.test(asked[0].user) && /lol the goose/.test(asked[0].user), 'speech, the camera and chat go in');
    await db.run('UPDATE stream_auto_title SET last_run_at = ? WHERE managed_stream_id = ?', ['2026-01-01 00:00:00', msId]);
    assert.strictEqual(await auto.runFor(await stream(), { llm: llm('the leak under the sink'), wordFilter: null, now, styles: [] }), 'auto');
    assert.strictEqual((await stream()).title, 'the leak under the sink');

    // The streamer's own edit wins for two intervals.
    await auto.record({ userId: uid, msId, streamId: sid, title: 'my own title', source: 'streamer' });
    await db.run('UPDATE stream_auto_title SET last_run_at = ? WHERE managed_stream_id = ?', ['2026-01-01 00:00:00', msId]);
    assert.strictEqual(await auto.runFor(await stream(), { llm: llm('something else entirely here'), wordFilter: null, now, styles: [] }), 'streamer-edited');

    // Every title kept, newest first, and the channel shows them.
    const h = await auto.historyOf({ userId: uid });
    assert.deepStrictEqual(h.map((x) => [x.title, x.source]), [['my own title', 'streamer'], ['the leak under the sink', 'auto'], ['fixing the pipes w/ the goose', 'start']]);
    assert.ok(/^\d{4}-\d\d-\d\dT/.test(h[0].at) && h[0].at.endsWith('Z'));
    assert.strictEqual(await auto.record({ userId: uid, msId, streamId: sid, title: 'my own title', source: 'streamer' }), false, 'not twice in a row');

    assert.ok(auto.similar('Fixing the pipes with the goose', 'fixing the pipes w/ the goose'));
    assert.ok(!auto.similar('the leak under the sink', 'fixing the pipes w/ the goose'));
    const ws = require('fs').readFileSync(require('path').join(__dirname, '../public/js/broadcast-workspace.js'), 'utf8');
    assert.ok(/id="gl-auto-title" role="switch"/.test(ws) && !/onclick="_glSuggestTitles/.test(ws), 'the go-live card has Auto title instead of Suggest');
    // 12-15 (the owner, the Go Live title box circled: "no input on auto title, pure vibes"): with Auto title on there is
    // no title box (hidden and disabled, so nothing typed counts as the streamer's edit); off, it is back.
    const paint = ws.slice(ws.indexOf('function _glAutoTitlePaint('), ws.indexOf('function _glAutoTitlePaint(') + 1200);
    assert.ok(/row\.classList\.toggle\('is-auto', !!_glAuto\.enabled\)/.test(paint) && /field\.disabled = !!_glAuto\.enabled;/.test(paint), 'Auto title on: no title box');
    const bcss = require('fs').readFileSync(require('path').join(__dirname, '../public/css/features/broadcast.css'), 'utf8');
    assert.ok(/\.gl-title-row\.is-auto \.gl-title-field \{ display: none; \}/.test(bcss), 'the box is hidden while it is on');
    assert.ok(!/Your own edit wins for a while/.test(ws), 'the toast no longer speaks of an edit there is no box for');

    // old-title-manual-hold: past titles are style examples (a copy of one is refused, and the start waits for the next
    // check instead of asking again every minute); the streamer's edit made while the AI writes is never overwritten.
    {
        const ms2 = (await db.createManagedStream({ user_id: uid, channel_id: null, slug: 'garage', title: 'Old garage tour', description: '', category: 'IRL', protocol: 'webrtc', streaming_method: 'browser', stream_key: 'g'.repeat(32), is_nsfw: 0 })).lastInsertRowid;
        await db.run("INSERT INTO streams (user_id, managed_stream_id, title, is_live, started_at, ended_at, duration_seconds) VALUES (?, ?, 'Old garage tour', 0, '2026-12-11 10:00:00', '2026-12-11 12:00:00', 7200)", [uid, ms2]);
        const sid2 = (await db.run('INSERT INTO streams (user_id, managed_stream_id, title, is_live, started_at) VALUES (?, ?, ?, 1, ?) RETURNING id', [uid, ms2, 'Old garage tour', started])).lastInsertRowid;
        await auto.saveSettings(ms2, uid, { enabled: true, every_minutes: 10 });
        const s2 = () => db.get('SELECT id, user_id, managed_stream_id, title, category, started_at FROM streams WHERE id = ?', [sid2]);
        const old = () => db.run('UPDATE stream_auto_title SET last_run_at = ? WHERE managed_stream_id = ?', ['2026-01-01 00:00:00', ms2]);
        let calls = 0;
        const say = (title, during) => ({ complete: async () => { calls++; if (during) await during(); return { json: { title } }; } });
        assert.strictEqual(await auto.titleFor({ slot: { id: ms2, title: 'x' }, stream: await s2(), userId: uid, start: true }, { llm: say('old GARAGE tour!'), styles: ['Old garage tour'], wordFilter: null }), null, 'a past title given back as it is is no title');
        calls = 0;
        assert.strictEqual(await auto.runFor(await s2(), { llm: say('Old garage tour'), wordFilter: null }), 'no-title', 'the start refuses a past title');
        assert.strictEqual((await s2()).title, 'Old garage tour', 'and writes nothing');
        assert.strictEqual(await auto.runFor(await s2(), { llm: say('a fresh garage title'), wordFilter: null }), 'not-due', 'a refused start waits for the next check');
        assert.strictEqual(calls, 1, 'one AI call, not one a minute');
        await old();
        assert.strictEqual(await auto.runFor(await s2(), { llm: say('sorting the garage shelves'), wordFilter: null }), 'start');
        await old();
        assert.strictEqual(await auto.runFor(await s2(), { llm: say('Old garage tour'), wordFilter: null, now, styles: ['Old garage tour', 'sorting the garage shelves'] }), 'no-title', 'a check refuses a past title too');
        assert.strictEqual(await auto.runFor(await s2(), { llm: say('x'), wordFilter: null, now }), 'not-due');
        // The streamer edits while the AI writes (the route records the edit and sets the title): their title stays.
        await old();
        const edit = async () => {
            await db.run('UPDATE streams SET title = ? WHERE id = ?', ['my title, typed mid-check', sid2]);
            await auto.record({ userId: uid, msId: ms2, streamId: sid2, title: 'my title, typed mid-check', source: 'streamer' });
        };
        assert.strictEqual(await auto.runFor(await s2(), { llm: say('wiring the garage lights', edit), wordFilter: null, now, styles: [] }), 'streamer-edited', 'an edit during the check wins');
        assert.strictEqual((await s2()).title, 'my title, typed mid-check', 'no stale overwrite of the live title');
        assert.notStrictEqual((await db.getManagedStreamById(ms2)).title, 'wiring the garage lights', "nor of the slot's");
        // A title changed with no history row (a stale tick row): the write still never lands over it.
        await db.run("DELETE FROM stream_title_history WHERE managed_stream_id = ? AND source = 'streamer'", [ms2]);
        await old();
        const stale = await s2();
        await db.run('UPDATE streams SET title = ? WHERE id = ?', ['changed elsewhere', sid2]);
        const bare = async () => { await db.run('UPDATE streams SET title = ? WHERE id = ?', ['changed again mid-check', sid2]); };
        assert.strictEqual(await auto.runFor(stale, { llm: say('wiring the garage lights', bare), wordFilter: null, now, styles: [] }), 'streamer-edited');
        assert.strictEqual((await s2()).title, 'changed again mid-check', 'the conditional write leaves a changed title alone');
        // The Go Live page's edit (PUT /managed/:id) writes the slot's title, then its history row: when the run checks
        // between the two (or the best-effort row is never written), the slot's new title must still not be overwritten,
        // and the live title not changed for it.
        await old();
        const slotEdit = async () => { await db.updateManagedStream(ms2, uid, { title: 'slot title typed mid-check' }); };
        const before = (await s2()).title;
        assert.strictEqual(await auto.runFor(await s2(), { llm: say('wiring the garage lights', slotEdit), wordFilter: null, now, styles: [] }), 'streamer-edited', "a slot edit during the check wins");
        assert.strictEqual((await db.getManagedStreamById(ms2)).title, 'slot title typed mid-check', "no stale overwrite of the slot's title");
        assert.strictEqual((await s2()).title, before, 'and the live title is left as it was');
        assert.strictEqual((await auto.historyOf({ msId: ms2, limit: 1 }))[0].title !== 'wiring the garage lights', true, 'nothing kept as written');
    }

    // A refused start is not retried as a start for the rest of the stream: a streamer who keeps one title (every past
    // stream "Coffee with Bob") gets that title back from the start prompt, which is refused as a copy. The next run, an
    // interval later, checks what is happening (speech, camera, chat) like every check, instead of asking the start
    // prompt again (no stream content, on their AI budget) every interval for the whole broadcast.
    {
        const ms3 = (await db.createManagedStream({ user_id: uid, channel_id: null, slug: 'coffee', title: 'Coffee with Bob', description: '', category: 'IRL', protocol: 'webrtc', streaming_method: 'browser', stream_key: 'c'.repeat(32), is_nsfw: 0 })).lastInsertRowid;
        await db.run("INSERT INTO streams (user_id, managed_stream_id, title, is_live, started_at, ended_at, duration_seconds) VALUES (?, ?, 'Coffee with Bob', 0, '2026-12-12 10:00:00', '2026-12-12 12:00:00', 7200)", [uid, ms3]);
        const sid3 = (await db.run('INSERT INTO streams (user_id, managed_stream_id, title, is_live, started_at) VALUES (?, ?, ?, 1, ?) RETURNING id', [uid, ms3, 'Coffee with Bob', started])).lastInsertRowid;
        await auto.saveSettings(ms3, uid, { enabled: true, every_minutes: 10 });
        const s3 = () => db.get('SELECT id, user_id, managed_stream_id, title, category, started_at FROM streams WHERE id = ?', [sid3]);
        const seen = [];
        const ai = (title) => ({ complete: async (o) => { seen.push(o); return { json: { title } }; } });
        const happening = { speech: 'we are rebuilding the espresso machine pump today', picture: 'A man opening an espresso machine', sounds: '', chat: 'nice pump', any: true };
        assert.strictEqual(await auto.runFor(await s3(), { llm: ai('Coffee with Bob'), wordFilter: null, now: happening }), 'no-title', 'the start gave back the one past title: refused');
        // The start was tried on this stream (a minute after it began); an interval has passed since.
        const tried = new Date(Date.now() - 19 * 60000).toISOString().replace('T', ' ').slice(0, 19);
        await db.run('UPDATE stream_auto_title SET last_run_at = ? WHERE managed_stream_id = ?', [tried, ms3]);
        seen.length = 0;
        assert.strictEqual(await auto.runFor(await s3(), { llm: ai('rebuilding the espresso pump'), wordFilter: null, now: happening }), 'auto', 'the next run is a check');
        assert.ok(!/just starting/.test(seen[0].system) && /espresso machine pump/.test(seen[0].user), 'it reads what is happening, not the start prompt again');
        assert.strictEqual((await s3()).title, 'rebuilding the espresso pump');
        // With nothing happening yet, the retry is still a start (there is nothing to check).
        const ms4 = (await db.createManagedStream({ user_id: uid, channel_id: null, slug: 'quiet', title: 'Quiet one', description: '', category: 'IRL', protocol: 'webrtc', streaming_method: 'browser', stream_key: 'q'.repeat(32), is_nsfw: 0 })).lastInsertRowid;
        const sid4 = (await db.run('INSERT INTO streams (user_id, managed_stream_id, title, is_live, started_at) VALUES (?, ?, ?, 1, ?) RETURNING id', [uid, ms4, 'Quiet one', started])).lastInsertRowid;
        await auto.saveSettings(ms4, uid, { enabled: true, every_minutes: 10 });
        const s4 = () => db.get('SELECT id, user_id, managed_stream_id, title, category, started_at FROM streams WHERE id = ?', [sid4]);
        const nothing = { speech: '', picture: '', sounds: '', chat: '', any: false };
        assert.strictEqual(await auto.runFor(await s4(), { llm: ai('Quiet one'), wordFilter: null, now: nothing }), 'no-title');
        await db.run('UPDATE stream_auto_title SET last_run_at = ? WHERE managed_stream_id = ?', [tried, ms4]);
        seen.length = 0;
        assert.strictEqual(await auto.runFor(await s4(), { llm: ai('a quiet evening in'), wordFilter: null, now: nothing }), 'start');
        assert.ok(/just starting/.test(seen[0].system), 'nothing to check yet: the start prompt again');
    }

    // Turned off or stopped while the AI writes: the page says "Auto title is off: write your own title" (or the stream
    // is over), so the late answer writes nothing: not the live title, not the slot's, not the history. And a stream
    // that ended before its turn in the tick gets no AI call at all.
    {
        const happening = { speech: 'we fix the bike chain', picture: 'A bike on a stand', sounds: '', chat: 'nice', any: true };
        const cases = [
            ['late-off', 'off', (ms) => auto.saveSettings(ms, uid, { enabled: false })],
            ['late-stop', 'ended', (ms, sid) => db.run('UPDATE streams SET is_live = 0, ended_at = ov_now() WHERE id = ?', [sid])],
        ];
        for (const [slug, want, during] of cases) {
            const ms = (await db.createManagedStream({ user_id: uid, channel_id: null, slug, title: 'Bike day', description: '', category: 'IRL', protocol: 'webrtc', streaming_method: 'browser', stream_key: slug.slice(5, 6).repeat(32), is_nsfw: 0 })).lastInsertRowid;
            const sid = (await db.run('INSERT INTO streams (user_id, managed_stream_id, title, is_live, started_at) VALUES (?, ?, ?, 1, ?) RETURNING id', [uid, ms, 'Bike day', started])).lastInsertRowid;
            await auto.saveSettings(ms, uid, { enabled: true, every_minutes: 10 });
            await auto.record({ userId: uid, msId: ms, streamId: sid, title: 'Bike day', source: 'start' });
            await db.run('UPDATE stream_auto_title SET last_run_at = ? WHERE managed_stream_id = ?', ['2026-01-01 00:00:00', ms]);
            const row = await db.get('SELECT id, user_id, managed_stream_id, title, category, started_at FROM streams WHERE id = ?', [sid]);
            const late = { complete: async () => { await during(ms, sid); return { json: { title: 'fixing the bike chain' } }; } };
            assert.strictEqual(await auto.runFor(row, { llm: late, wordFilter: null, now: happening, styles: [] }), want, `${slug}: the late answer is not written`);
            assert.strictEqual((await db.get('SELECT title FROM streams WHERE id = ?', [sid])).title, 'Bike day', `${slug}: the live title stays`);
            assert.strictEqual((await db.getManagedStreamById(ms)).title, 'Bike day', `${slug}: the slot's title stays`);
            assert.strictEqual((await auto.historyOf({ msId: ms, limit: 1 }))[0].title, 'Bike day', `${slug}: nothing kept as written`);
            if (want === 'ended') {
                await db.run('UPDATE stream_auto_title SET last_run_at = ? WHERE managed_stream_id = ?', ['2026-01-01 00:00:00', ms]);
                let asked = 0;
                assert.strictEqual(await auto.runFor(row, { llm: { complete: async () => { asked++; return { json: { title: 'another bike title' } }; } }, wordFilter: null, now: happening, styles: [] }), 'ended', 'a tick row of a stream that ended since');
                assert.strictEqual(asked, 0, 'no AI call for a stream that is over');
            }
        }
    }
    console.log('auto title: a start title in their style, then what is happening, their edits win, every title kept');
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
