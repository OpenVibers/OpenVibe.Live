'use strict';
/**
 * The Rundown's episode pictures: a job that answers late never overrides the owner's remake.
 *
 * The job claims a row and then waits on Media's frames and the AI (minutes at worst). Meanwhile the owner may press
 * "remake": the words are judged again (refused when they are now explicit) and the row goes back in line with a fresh
 * attempt. The late answer of the earlier run must then change nothing: not mark a refused episode done (its picture
 * would show again on every Rundown page), not swallow the remake, and not leave its own Idempotency-Key on the fresh
 * row for the remake to replay.
 *
 *   refused, first run   a remake that refuses the words while a first run is waiting: it stays refused, no picture
 *   refused, art upgrade the same while a done picture's art is being asked for again
 *   remade               a remake (words fine) while a run is waiting: the remake stays pending with no key of the old
 *                        run, the last finished picture still shows, and the next tick makes the remake's picture
 */
const assert = require('node:assert/strict');
process.env.NODE_ENV = 'test';
console.warn = () => {};
const quiet = console.log;
console.log = (...a) => { if (!/^\[/.test(String(a[0]))) quiet(...a); };

const db = require('../server/db/database');
const pictures = require('../server/rundown/pictures');
const read = require('../server/rundown/read');
const art = require('../server/rundown/art');
const media = require('../server/media-client');
const ai = require('../server/ai/ai-service');
const llm = require('../server/ai/llm');
const sharp = require('sharp');

const NAME = 'rdlate' + Date.now().toString(36);
const MEDIA = 'https://openvibe.media';

(async () => {
    await db.initDb();
    await db.setSetting('ai_enabled', 'true');
    await db.setSetting(pictures.SETTINGS.enabled, 'true');
    await db.setSetting(pictures.SETTINGS.model, 'openai/gpt-image-1-mini');
    await db.setSetting(pictures.SETTINGS.monthly_cap_usd, '');

    await db.createUser({ username: NAME, display_name: 'Goosely', stream_key: NAME.padEnd(32, '0') });
    const goose = Number((await db.get('SELECT id FROM users WHERE username = ?', [NAME])).id);
    await db.ensureChannel(goose);
    const episodeOf = async (word) => {
        const id = Number((await db.createStream({ user_id: goose, title: `The ${word} stream`, category: 'Science & Technology', protocol: 'rtmp' })).lastInsertRowid);
        await db.run(`UPDATE streams SET is_live = 0, started_at = datetime('now', '-3 hours'), ended_at = datetime('now', '-2 hours'), duration_seconds = 3600 WHERE id = ?`, [id]);
        await db.run(`INSERT INTO rundown_episodes (stream_id, user_id, title, logline, recap, chapters_json, vod_id, minutes, aired_at)
            VALUES (?, ?, ?, ?, ?, '[]', 99, 60, datetime('now', '-1 hours'))`, [id, goose, `The ${word} episode`, `A night about ${word} fridges.`, `He opened with ${word} fridges.`]);
        await db.run(`INSERT INTO rundown_segments (stream_id, user_id, topic_id, start_sec, end_sec, title, what, take, score, quotes_json, mentions, said_at)
            VALUES (?, ?, NULL, 0, 20, ?, ?, ?, 4, '[]', '{}', datetime('now', '-1 hours'))`, [id, goose, `The ${word} bit`, `He read about ${word} fridges.`, `He thinks ${word} fridges are fine.`]);
        return id;
    };
    const done = (id, url, error = null) => db.run(`INSERT INTO rundown_pictures (stream_id, user_id, status, media_url, error, attempts, next_attempt_at, done_at)
        VALUES (?, ?, 'done', ?, ?, 1, datetime('now', '-1 minutes'), ov_now())
        ON CONFLICT (stream_id) DO UPDATE SET status = 'done', media_url = excluded.media_url, error = excluded.error, attempts = 1,
            next_attempt_at = excluded.next_attempt_at, done_at = ov_now()`, [id, goose, url, error]);
    const explicitNow = (id) => db.run("UPDATE rundown_episodes SET title = 'Porn night', logline = 'A night of porn.' WHERE stream_id = ?", [id]);
    const row = (id) => db.get('SELECT * FROM rundown_pictures WHERE stream_id = ?', [id]);
    const shown = async (id) => (await read.episode(id)).episode.picture_url;

    // The upstreams: Media's frames wait on a gate (the slow answer), the AI draws, Media stores a new file per upload.
    const frame = (seed) => sharp({ create: { width: 320, height: 180, channels: 3, noise: { type: 'gaussian', mean: 90 + seed * 20, sigma: 60 } } }).jpeg().toBuffer();
    const frames = await Promise.all([0, 1, 2, 3].map(frame));
    const png = (await sharp({ create: { width: 4, height: 4, channels: 3, background: '#0aa' } }).png().toBuffer()).toString('base64');
    let gate = null;
    const hold = () => {
        let open, entered;
        const reached = new Promise((r) => { entered = r; });
        const released = new Promise((r) => { open = r; });
        gate = { reached, open: () => open(), entered: () => entered(), released };
        return gate;
    };
    art.framesOf = async () => {
        if (gate) { const g = gate; gate = null; g.entered(); await g.released; }
        return { state: 'ready', frames, times: [60, 300, 900, 1500] };
    };
    const keys = [];
    ai.image = async (o) => { keys.push(o.idempotencyKey); return { ok: true, b64: png, model: 'gpt-image-1-mini', cost_usd: 0, run_id: 'run_' + keys.length }; };
    ai.run = async () => null;
    llm.isEnabled = async () => true;
    llm.bulkWithinBudget = async () => true;
    // The job must reach the frames step; one that settles first fails here instead of waiting.
    const reach = (g, job) => Promise.race([g.reached, job.then((o) => { throw new Error('the job settled before it asked for frames: ' + JSON.stringify(o)); })]);
    let uploads = 0;
    media.uploadFile = async () => { uploads += 1; return { key: `rundown-late-${uploads}.jpg`, url: `/f/rundown-late-${uploads}.jpg` }; };
    media.publicUrl = (u) => (u ? (String(u).startsWith('https://') ? String(u) : MEDIA + u) : null);

    // ── A first run is waiting when the owner's remake refuses the words ──
    const first = await episodeOf('first');
    await done(first, MEDIA + '/f/rundown-first-old.jpg');
    assert.equal((await pictures.remake(first)).status, 'pending');
    const g1 = hold();
    let late = pictures.tick({ streamId: first });
    await reach(g1, late);
    assert.equal((await row(first)).status, 'working', 'the job holds the row');
    await explicitNow(first);
    assert.equal((await pictures.remake(first)).status, 'refused', 'the remake refuses the explicit words');
    g1.open();
    let out = await late;
    let r = await row(first);
    assert.equal(r.status, 'refused', `a late first run leaves the refusal standing (${JSON.stringify(out)})`);
    assert.equal(await shown(first), null, 'and no picture shows for the refused episode');

    // ── The art upgrade of a done picture is waiting when the owner's remake refuses the words ──
    const upgrade = await episodeOf('upgrade');
    await done(upgrade, MEDIA + '/f/rundown-upgrade-old.jpg', 'art: AI is off or past its budget');
    const g2 = hold();
    late = pictures.tick({ streamId: upgrade });
    await reach(g2, late);
    await explicitNow(upgrade);
    assert.equal((await pictures.remake(upgrade)).status, 'refused');
    g2.open();
    out = await late;
    assert.equal(out.upgrade, true, 'the job was upgrading the done picture');
    r = await row(upgrade);
    assert.equal(r.status, 'refused', `a late art upgrade leaves the refusal standing (${JSON.stringify(out)})`);
    assert.equal(await shown(upgrade), null, 'and no picture shows for the refused episode');

    // ── A remake with fine words while a run is waiting: the remake is not swallowed ──
    const remade = await episodeOf('remade');
    await done(remade, MEDIA + '/f/rundown-remade-old.jpg');
    assert.equal((await pictures.remake(remade)).status, 'pending');
    const g3 = hold();
    late = pictures.tick({ streamId: remade });
    await reach(g3, late);
    assert.equal((await pictures.remake(remade)).status, 'pending', 'the owner remakes again');
    g3.open();
    out = await late;
    r = await row(remade);
    assert.equal(r.status, 'pending', `the second remake still waits for its own run (${JSON.stringify(out)})`);
    assert.equal(r.idem_key, null, 'and carries no key of the earlier run');
    assert.equal(await shown(remade), MEDIA + '/f/rundown-remade-old.jpg', 'the last finished picture shows meanwhile');
    keys.length = 0;
    out = await pictures.tick({ streamId: remade });
    assert.equal(out.status, 'done', 'the next tick makes the remake\'s picture');
    assert.match(await shown(remade), /rundown-late-\d+\.jpg$/, 'and it replaces the old one');

    console.log('rundown-picture-late: a late run never overrides a remake: a refusal stands, a remake waits for its own run');
    process.exit(0);
})().catch((error) => { console.error(error); process.exit(1); });
