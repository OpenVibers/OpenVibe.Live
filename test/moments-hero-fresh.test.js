'use strict';
/**
 * The home's AI moments follow the same freshness policy as every automated cutter (clip-policy.js).
 *
 * The plan (316, HANDOFF 10-29): "Homepage moments still selected old material; apply the same freshness policy." The
 * moments job kept every earlier moment whenever a run found fewer than four, and kept the whole set untouched when no
 * source was fresh, so months-old footage stayed on an active site's home. A carried moment now stays only while its
 * stream ended in the last 48 hours, or the site is quiet, or it was an archive pick and its channel is still quiet.
 *
 *   node test/moments-hero-fresh.test.js
 */
const assert = require('assert');
console.warn = () => {};
console.log = ((log) => (...a) => { if (!String(a[0]).startsWith('[')) log(...a); })(console.log);

(async () => {
    const db = require('../server/db/database');
    await db.initDb();
    const raw = db.getDb();
    const media = require('../server/media-client');
    const moments = require('../server/ai/ai-moments-job');
    const { keepHeroFull, heroStamp, heroStillFresh } = moments._internals;

    const HOUR = 3600_000, DAY = 24 * HOUR;
    const now = Math.floor(Date.now() / 1000) * 1000;
    const text = (ms) => new Date(ms).toISOString().replace('T', ' ').slice(0, 19);
    const m = (vodId, stamp = {}) => ({ vodId, offset: 10, title: `t${vodId}`, pasteSlug: `p-${vodId}`, ...stamp });
    const active = { now, site: { quiet: false } };

    // ── The stamp a moment carries ─────────────────────────────
    const stamped = heroStamp(m(1), { vod_id: 1, user_id: '3', ended_at: now - HOUR, captured_at: now - 5 * DAY, archival: false });
    assert.deepStrictEqual([stamped.endedAt, stamped.capturedAt, stamped.archival, stamped.userId, stamped.title], [now - HOUR, now - 5 * DAY, false, 3, 't1']);
    assert.deepStrictEqual([heroStamp(m(2), undefined).endedAt, heroStamp(m(2), undefined).userId], [null, null], 'no pool row: no stamp, no crash');

    // ── Whether an earlier moment may stay ─────────────────────
    // A long broadcast that started five days ago and ended two hours ago is fresh: the clock is its end.
    assert.ok(heroStillFresh(m(1, { endedAt: now - 2 * HOUR, capturedAt: now - 5 * DAY }), active), 'long stream that ended recently stays');
    assert.ok(heroStillFresh(m(1, { endedAt: now - 47 * HOUR }), active), '47 hours stays');
    assert.ok(!heroStillFresh(m(1, { endedAt: now - 49 * HOUR }), active), '49 hours goes on an active site');
    assert.ok(!heroStillFresh(m(1, { endedAt: now - 60 * DAY, capturedAt: now - 60 * DAY }), active), 'months-old footage goes on an active site');
    // Unknown age (a moment made before the stamp) is not fresh, as an unknown-age source is not.
    assert.ok(!heroStillFresh(m(1), active), 'an unstamped moment goes');
    assert.ok(!heroStillFresh(null, active));
    // A quiet site keeps its archive (90 days), as the picker would.
    assert.ok(heroStillFresh(m(1, { endedAt: now - 5 * DAY, capturedAt: now - 5 * DAY }), { now, site: { quiet: true } }), 'quiet site keeps a 5-day-old moment');
    assert.ok(!heroStillFresh(m(1, { endedAt: now - 100 * DAY, capturedAt: now - 100 * DAY }), { now, site: { quiet: true } }), 'never past the 90-day archive');
    // A quiet channel keeps its archive pick, and only that.
    const pick = { endedAt: now - 5 * DAY, capturedAt: now - 5 * DAY, userId: 3 };
    assert.ok(heroStillFresh(m(1, { ...pick, archival: true }), { ...active, quietChannels: new Set([3]) }), 'archive pick of a quiet channel stays');
    assert.ok(!heroStillFresh(m(1, { ...pick, archival: true }), { ...active, quietChannels: new Set([4]) }), 'its channel streamed again: it goes');
    assert.ok(!heroStillFresh(m(1, { ...pick, archival: false }), { ...active, quietChannels: new Set([3]) }), 'a non-archive pick does not reopen the archive');

    // ── keepHeroFull carries only what the check allows ────────
    const fresh = (x) => heroStillFresh(x, active);
    const old = m(1, { endedAt: now - 30 * DAY }), recent = m(2, { endedAt: now - HOUR }), unstamped = m(3);
    assert.deepStrictEqual(keepHeroFull([m(9)], [old, recent, unstamped], 4, fresh).map((x) => x.vodId), [9, 2], 'stale and unstamped moments are not carried');
    assert.deepStrictEqual(keepHeroFull([m(9)], [old, recent], 4).map((x) => x.vodId), [9], 'no check: nothing is carried');
    assert.deepStrictEqual(keepHeroFull([old], [], 4, fresh).map((x) => x.vodId), [1], "this run's own picks are not re-judged");

    // ── A run with no fresh source on an active site ───────────
    const addUser = async (id, username) => await raw.prepare(
        `INSERT INTO users (id, username, display_name, email, password_hash, role, created_at) OVERRIDING SYSTEM VALUE
         VALUES (?, ?, ?, ?, 'x', 'streamer', '2025-01-01 00:00:00')`).run(id, username, username, `${username}@x`);
    if (!await db.getUserById(3)) { await addUser(3, 'alice'); await db.ensureChannel(3); }
    const ch = await db.getChannelByUserId(3);
    const mkStream = async (startedMs, endedMs) => {
        const id = Number((await db.createStream({ user_id: 3, channel_id: ch.id, title: 'stream', protocol: 'rtmp' })).lastInsertRowid);
        await db.run('UPDATE streams SET started_at = ?, is_live = 0, ended_at = ? WHERE id = ?', [text(startedMs), text(endedMs), id]);
        return id;
    };
    const reset = async () => {
        await raw.prepare('DELETE FROM analytics_events').run();
        await raw.prepare('DELETE FROM streams').run();
    };
    media.listVods = async () => ({ vods: [] });   // Media answers, with nothing fresh to pick from
    const before = [m(1, { endedAt: now - 30 * DAY, capturedAt: now - 30 * DAY }), m(2, { endedAt: now - 2 * HOUR, capturedAt: now - 5 * DAY }), m(3)];
    const saved = async () => JSON.parse(await db.getState('home_hero_moments'));

    await reset();
    await mkStream(now - 5 * DAY, now - 2 * HOUR);
    await db.run(`INSERT INTO analytics_events (service, event_type, is_bot, created_at) VALUES ('live', 'pageview', 0, ?)`, [text(now - HOUR)]);
    await db.setState('home_hero_moments', JSON.stringify({ moments: before, usedVods: [7], updated_at: now - 7 * HOUR }));
    await moments.tick({ force: true });
    let after = await saved();
    assert.deepStrictEqual(after.moments.map((x) => x.vodId), [2], 'active site: only the moment whose stream ended recently stays');
    assert.deepStrictEqual([after.usedVods, after.updated_at], [[7], now - 7 * HOUR], 'the rest of the state is kept, the run time too');

    // The same set on a quiet site (no footage and no person for 72 hours): the archive stays open, nothing old goes
    // except the unstamped one.
    await reset();
    await mkStream(now - 6 * DAY, now - 4 * DAY);
    await db.run(`INSERT INTO analytics_events (service, event_type, is_bot, created_at) VALUES ('live', 'pageview', 0, ?)`, [text(now - 4 * DAY)]);
    await db.setState('home_hero_moments', JSON.stringify({ moments: before, updated_at: now - 7 * HOUR }));
    await moments.tick({ force: true });
    after = await saved();
    assert.deepStrictEqual(after.moments.map((x) => x.vodId), [1, 2], 'quiet site: the archive moments stay');

    // Media down: the run judges nothing (an outage is neither activity nor quietness) and the set stays as it was.
    await reset();
    await mkStream(now - 5 * DAY, now - 2 * HOUR);
    await db.run(`INSERT INTO analytics_events (service, event_type, is_bot, created_at) VALUES ('live', 'pageview', 0, ?)`, [text(now - HOUR)]);
    media.listVods = async () => { throw new Error('down'); };
    await db.setState('home_hero_moments', JSON.stringify({ moments: before, updated_at: now - 7 * HOUR }));
    await moments.tick({ force: true });
    after = await saved();
    assert.deepStrictEqual(after.moments.map((x) => x.vodId), [1, 2, 3], 'Media down: the set is left alone');

    console.log('home moments follow the freshness policy: all checks passed');
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
