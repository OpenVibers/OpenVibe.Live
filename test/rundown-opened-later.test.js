'use strict';
/**
 * The owner, 2026-12-28: "make it so that when … they're publicized, it'll also … publicize those again … if they
 * publicize it, like shit like the rundown works and stuff … like if they do it after the fact".
 *
 * A recording is often "anyone with the link" while its stream is written up, and made public later. From then on:
 *   - its takes, which their topics' pages passed over, count as new ones (rundown_topic_summary_takes);
 *   - its episode goes to global chat as a fresh one does, once, for a day after the stream;
 *   - the Today card and a finished day's summary, written without those takes, are due again.
 * Made stricter, or public when it was already: nothing of that. The episode's own "Only me" still wins.
 *
 *   node --import ./test/helpers/pg-preload.mjs test/rundown-opened-later.test.js
 */
const assert = require('assert');

process.env.NODE_ENV = 'test';
process.env.OV_CHAT_INTERNAL_URL = '';
const say = console.log;
console.log = (...a) => { if (!/^\[/.test(String(a[0]))) say(...a); };
console.warn = () => {};

(async () => {
    const db = require('../server/db/database');
    await db.initDb();
    const lines = [];
    require('../server/chat/chat-delivery').message = async (line) => { lines.push(line); return true; };
    const media = require('../server/media-client');
    const vods = {};   // id → { stream_id, visibility }
    media.getVod = async (id) => { const v = vods[Number(id)]; if (!v) throw Object.assign(new Error('gone'), { status: 404 }); return { id: Number(id), ...v, is_public: v.visibility === 'public' }; };
    const visibility = require('../server/rundown/visibility');
    const desk = require('../server/rundown/desk');
    const today = require('../server/rundown/today');

    await db.createUser({ username: 'openedgoose', email: 'openedgoose@example.test', password_hash: 'x', display_name: 'Goose', stream_key: 'openedgoose'.padEnd(32, '0') });
    const user = (await db.get('SELECT id FROM users WHERE username = ?', ['openedgoose'])).id;
    await db.ensureChannel(user);
    const topic = Number((await db.run("INSERT INTO rundown_topics (slug, title, takes, streamers, status, first_seen_at, last_seen_at) VALUES ('fridges', 'Fridges', 4, 1, 'live', ov_now(), ov_now()) RETURNING id")).lastInsertRowid);
    let vod = 9500;
    /** An ended stream with an episode, two takes on the topic, and one audience heard for its recording. */
    const stream = async (audience, { endedH = 2 } = {}) => {
        const id = Number((await db.createStream({ user_id: user, title: 'T', category: 'irl', protocol: 'rtmp' })).lastInsertRowid);
        await db.run("UPDATE streams SET is_live = 0, started_at = datetime('now', ?), ended_at = datetime('now', ?), duration_seconds = 3600 WHERE id = ?", [`-${endedH + 1} hours`, `-${endedH} hours`, id]);
        const v = ++vod;
        vods[v] = { stream_id: id, visibility: { link: 'unlisted' }[audience] || audience };
        const takes = [];
        for (let i = 1; i <= 2; i++) {
            takes.push(Number((await db.run(`INSERT INTO rundown_segments (stream_id, user_id, topic_id, start_sec, end_sec, title, what, take, score, quotes_json, vod_id, said_at, status)
                VALUES (?, ?, ?, ?, ?, 'Take', 'They talked.', NULL, 4, '[]', ?, ov_now(), 'live') RETURNING id`, [id, user, topic, i * 60, i * 60 + 30, v])).lastInsertRowid));
        }
        await db.run("INSERT INTO rundown_episodes (stream_id, user_id, vod_id, title, aired_at, status) VALUES (?, ?, ?, ?, ov_now(), 'live')", [id, user, v, `Episode ${id}`]);
        await db.run('INSERT INTO rundown_visibility (stream_id, vod_audience) VALUES (?, ?)', [id, audience]);
        // The topic's page passed the first over (it was not everyone's) and was written from the second, say.
        await db.run('INSERT INTO rundown_topic_summary_takes (topic_id, take_id, included) VALUES (?, ?, false), (?, ?, true)', [topic, takes[0], topic, takes[1]]);
        return { id, vod: v, takes };
    };
    const kept = async (s) => (await db.all('SELECT take_id, included FROM rundown_topic_summary_takes WHERE take_id IN (?, ?) ORDER BY take_id', s.takes)).map((r) => Number(r.take_id));
    const said = (s) => lines.filter((l) => l.metadata && l.metadata.rundown_episode === s.id);
    const change = async (s, to) => { vods[s.vod].visibility = to; await visibility.noteVodChange(s.vod, s.id, to, []); };
    const until = async (what, fn) => { for (let i = 0; i < 100; i++) { if (await fn()) return; await new Promise((r) => setTimeout(r, 30)); } assert.fail(`never: ${what}`); };
    const quiet = () => new Promise((r) => setTimeout(r, 400));

    // 1. Anyone with the link while it was written up, public two hours after the stream.
    const a = await stream('link');
    await change(a, 'public');
    await until('announced', () => said(a).length === 1);
    assert.match(said(a)[0].message, new RegExp(`Goose: “Episode ${a.id}”`));
    assert.strictEqual(said(a)[0].key, `rundown:episode:${a.id}`, 'by the key a fresh one has: never twice in chat');
    assert.deepStrictEqual(await kept(a), [a.takes[1]], 'the take passed over is new to its topic now; the one written from is not');

    // 2. Public already: nothing again. Unlisted: nothing either.
    await change(a, 'public'); await change(a, 'unlisted'); await quiet();
    assert.strictEqual(said(a).length, 1);

    // 3. Made public two days later: its takes are taken up, but it is no news for global chat.
    const old = await stream('private', { endedH: 48 });
    await change(old, 'public');
    await until('taken up', async () => (await kept(old)).length === 1);
    await quiet(); assert.strictEqual(said(old).length, 0);

    // 4. The streamer keeps the episode itself to themself: the recording's change does not announce it.
    const own = await stream('link');
    await db.run("INSERT INTO rundown_prefs (user_id, default_audience) VALUES (?, 'private') ON CONFLICT (user_id) DO UPDATE SET default_audience = 'private'", [user]);
    await change(own, 'public'); await quiet();
    assert.strictEqual(said(own).length, 0, 'its own setting is stricter');
    await db.run('DELETE FROM rundown_prefs WHERE user_id = ?', [user]);

    // 5. Media says at that moment that it is not public after all: not announced.
    const back = await stream('link');
    vods[back.vod].visibility = 'unlisted';
    await visibility.noteVodVisibility(back.id, 'public'); await quiet();
    assert.strictEqual(said(back).length, 0, 'Media is asked last');

    // 6. The change arrives inside the inbox's transaction: taken up after it is committed, and not when it is rolled back.
    const tx = await stream('link'), undone = await stream('link');
    vods[tx.vod].visibility = 'public'; vods[undone.vod].visibility = 'public';
    await db.getDb().tx(async () => { await visibility.noteVodChange(tx.vod, tx.id, 'public', []); });
    await until('announced after the commit', () => said(tx).length === 1);
    await assert.rejects(db.getDb().tx(async () => { await visibility.noteVodChange(undone.vod, undone.id, 'public', []); throw new Error('no'); }), /no/);
    await quiet(); assert.strictEqual(said(undone).length, 0);

    // 7. Today's card: due when the day has more public takes than it was written from, though none is newer.
    const stored = { version: 3, generated_at: Date.now() - 31 * 60_000, latest_take_id: 900, take_count: 4 };
    assert.strictEqual(today.isDue(stored, { total: 4, latest_take_id: 900 }), false);
    assert.strictEqual(today.isDue(stored, { total: 6, latest_take_id: 900 }), true, 'a recording made public after the fact');
    assert.strictEqual(today.isDue({ ...stored, generated_at: Date.now() }, { total: 6, latest_take_id: 900 }), false, 'still at most once in half an hour');
    assert.strictEqual(typeof desk.opened, 'function');
    console.log('rundown-opened-later: ok');
    process.exit(0);
})().catch((err) => { console.error(err); process.exit(1); });
