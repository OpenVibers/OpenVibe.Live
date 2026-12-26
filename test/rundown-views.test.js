'use strict';
/**
 * The Rundown's takes and episodes say their views (the owner, 12-25: "add the views feature to everything else, like
 * pastes and posts"), in the one view store there is (openvibe-shared ov-views.js, OpenVibe.Media's counts):
 *
 *   read path   a take and an episode everyone may see are `counted`; one kept to a link, one whose recording is
 *               private, an adults-only one and one whose check failed are not (an error is never "public")
 *   cards       every take and episode card carries its ref (live:take:<id>, live:episode:<stream id>) and the place
 *               for its number beside its time; one that is not counted carries neither
 *   the page    an episode's page says it is open (data-ov-view-open), not for a private one, nor for a browser that
 *               asked not to be tracked, which still sees the numbers
 *
 *   node test/rundown-views.test.js
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const db = require('../server/db/database');

const NAME = 'rdviews' + Date.now().toString(36);

async function seed() {
    const user = async (name) => {
        await db.createUser({ username: name, display_name: name, stream_key: name.padEnd(32, '0') });
        const id = Number((await db.get('SELECT id FROM users WHERE username = ?', [name])).id);
        await db.ensureChannel(id);
        return id;
    };
    const goose = await user(NAME);
    const linky = await user(NAME + 'l');
    await db.run("INSERT INTO rundown_prefs (user_id, default_audience) VALUES (?, 'link')", [linky]);
    const ids = {};
    let hour = 0;
    for (const [word, owner] of [['pub', goose], ['adult', goose], ['vodprivate', goose], ['link', linky]]) {
        hour += 1;
        const id = Number((await db.createStream({ user_id: owner, title: `The ${word} stream`, category: 'Science & Technology', protocol: 'rtmp' })).lastInsertRowid);
        await db.run(`UPDATE streams SET is_live = 0, started_at = datetime('now', '-${hour + 2} hours'), ended_at = datetime('now', '-${hour + 1} hours'), duration_seconds = 3600 WHERE id = ?`, [id]);
        await db.run(`INSERT INTO rundown_episodes (stream_id, user_id, title, logline, recap, chapters_json, vod_id, minutes, aired_at)
            VALUES (?, ?, ?, 'Fridges.', 'Fridges.', '[]', NULL, 60, datetime('now', '-${hour} hours'))`, [id, owner, `The ${word} episode`]);
        await db.run(`INSERT INTO rundown_segments (stream_id, user_id, topic_id, start_sec, end_sec, title, what, score, quotes_json, mentions, said_at)
            VALUES (?, ?, NULL, 0, 20, ?, 'He read about fridges.', 5, '[]', '{}', datetime('now', '-${hour} hours'))`, [id, owner, `The ${word} bit`]);
        ids[word] = id;
    }
    await db.run('UPDATE streams SET is_nsfw = 1 WHERE id = ?', [ids.adult]);
    await db.run("INSERT INTO rundown_visibility (stream_id, vod_audience) VALUES (?, 'private')", [ids.vodprivate]);
    return { ids, goose, linky };
}

// rundown.js as the page runs it, with only what app.js would give it.
function page() {
    const ctx = vm.createContext({
        navigator: {}, document: { addEventListener() {}, getElementById: () => null, querySelector: () => null, querySelectorAll: () => [] },
        location: { pathname: '/rundown', search: '' }, URL, URLSearchParams, console,
        videoHref: (kind, id) => `/${kind}/${id}`, handleLinkClick: () => false, ovViewsOptedOut: () => !!(ctx.navigator.globalPrivacyControl),
    });
    vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'rundown.js'), 'utf8'), ctx);
    return ctx;
}

(async () => {
    await db.initDb();
    const read = require('../server/rundown/read');
    const browse = require('../server/rundown/browse');
    const { ids, goose, linky } = await seed();
    const pub = ids.pub;

    // ── the read path ──
    const owner = (userId) => ({ viewer: { userId, key: 'k' + userId } });
    const mineGoose = await read.streamer(NAME, owner(goose));
    const counted = (list) => Object.fromEntries(list.map((x) => [x.stream_id, x.counted]));
    assert.deepStrictEqual(counted(mineGoose.episodes), { [pub]: true, [ids.adult]: false, [ids.vodprivate]: false }, 'only the public episode is counted, even for its owner');
    const mineLink = await read.streamer(NAME + 'l', owner(linky));
    assert.deepStrictEqual(counted(mineLink.episodes), { [ids.link]: false }, 'an episode kept to its link is not counted');
    const found = await browse.browse({ streamer: NAME });
    assert.deepStrictEqual(counted(found.episodes), { [pub]: true, [ids.adult]: false }, 'the gathered pages count the public episode; an adults-only one is shown, not counted');
    assert.deepStrictEqual(counted(found.takes), { [pub]: true, [ids.adult]: false }, 'and their takes');
    const feed = await read.streamsFeed({});
    const issue = feed.streams.find((g) => g.stream_id === pub);
    assert.strictEqual(issue.episode.counted, true, 'the front page knows its episode is counted');
    const ep = await read.episode(pub);
    assert.strictEqual(ep.episode.counted, true);
    assert.ok(ep.segments.length && ep.segments.every((s) => s.counted === true), 'its takes on its page are counted');
    const priv = await read.episode(ids.vodprivate, owner(goose));
    assert.ok(priv && priv.episode.counted === false && priv.segments.every((s) => s.counted === false), 'a private recording\'s episode and takes are not counted, even on its owner\'s own page');
    const all = db.all;
    db.all = async (sql, ...rest) => { if (/agent_streams av/.test(sql)) throw new Error('down'); return all.call(db, sql, ...rest); };
    try {
        const failed = await read.episode(pub);
        assert.ok(failed.episode.counted === false && failed.segments.every((s) => s.counted === false), 'a check that failed counts nothing');
    } finally { db.all = all; }
    // The page's own check (its share row read again) failed: Only me for its owner, so nothing on it is counted.
    const get = db.get;
    db.get = async (sql, ...rest) => { if (/kind = 'rundown-episode' AND resource_id = \?\) AS audience/.test(sql)) throw new Error('down'); return get.call(db, sql, ...rest); };
    try {
        const unsure = await read.episode(pub, owner(goose));
        assert.ok(unsure && unsure.episode.counted === false && unsure.segments.every((s) => s.counted === false), 'the page\'s own failed check counts nothing on it');
    } finally { db.get = get; }

    // ── the cards ──
    const ui = page();
    const take = ep.segments[0], episode = ep.episode;
    const off = { ...take, counted: false }, offEp = { ...episode, counted: false };
    const takeRef = `live:take:${take.id}`, epRef = `live:episode:${pub}`;
    const cards = [
        ['a take', ui._rdTake(take), ui._rdTake(off), takeRef],
        ['the top take', ui._rdLead(take), ui._rdLead(off), takeRef],
        ['a take in a stream', ui._rdBrief(take), ui._rdBrief(off), takeRef],
        ['a found take', ui._rdTakeResult(take), ui._rdTakeResult(off), takeRef],
        ['an episode', ui._rdEpisodeCard(episode), ui._rdEpisodeCard(offEp), epRef],
        ['a found episode', ui._rdEpisodeResult(episode), ui._rdEpisodeResult(offEp), epRef],
        ['a stream on the front page', ui._rdIssue({ ...issue, takes: [] }), ui._rdIssue({ ...issue, takes: [], episode: { ...issue.episode, counted: false } }), epRef],
    ];
    for (const [what, on, notOn, ref] of cards) {
        assert.ok(on.includes(` data-ov-view="${ref}"`), `${what} carries its ref`);
        assert.ok(on.includes(`<span class="rd-seen" data-ov-view-count="${ref}"></span>`), `${what} has the place for its number`);
        assert.ok(!/data-ov-view/.test(notOn), `${what} that is not counted carries neither`);
    }
    for (const [what, on] of cards.filter(([w]) => !/in a stream/.test(w))) {
        assert.match(on, /<span class="rd-when"><time [^>]*>[^<]*<\/time>(?:[^<]*)<span class="rd-seen"/, `${what}: the number stands with its time`);
    }

    // ── the page ──
    const root = { innerHTML: '' };
    ui.api = async () => ep;
    await ui._rdEpisode(root, String(pub));
    assert.ok(root.innerHTML.startsWith(`<article class="rd-page" data-ov-view-open="${epRef}">`), 'the episode page says it is open');
    assert.ok(root.innerHTML.includes(`data-ov-view-count="${epRef}"`), 'and says its number by its author and date');
    ui.api = async () => priv;
    await ui._rdEpisode(root, String(ids.vodprivate));
    const privRefs = new RegExp(`live:(?:episode:${ids.vodprivate}|take:(?:${priv.segments.map((x) => x.id).join('|')}))"`);
    assert.ok(!/data-ov-view-open/.test(root.innerHTML) && !privRefs.test(root.innerHTML), 'a private episode\'s page is not opened, nor it or its takes counted');
    assert.ok(root.innerHTML.includes(` data-ov-view="${epRef}"`), 'its owner\'s public episode under it still is');
    ui.navigator.globalPrivacyControl = true;
    ui.api = async () => ep;
    await ui._rdEpisode(root, String(pub));
    assert.ok(!/data-ov-view(?:-open)?="/.test(root.innerHTML) && root.innerHTML.includes(`data-ov-view-count="${epRef}"`), 'a browser that asked not to be tracked sends nothing and still sees the numbers');
    assert.ok(!ui._rdTake(take).includes(' data-ov-view="'), 'nor are its cards counted');

    console.log('rundown-views: public takes and episodes carry their refs and numbers; private, link, adults-only and unchecked ones neither');
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
