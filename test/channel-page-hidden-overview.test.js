/**
 * The server-rendered channel page reads its AI overview through server/media-proxy/hidden-streams.js, like every
 * other public reader (#1865), while it also waits at most LIST_WAIT_MS for it (OPS-06). An overview written while a
 * stream that is private now was still public is left out of the page's snapshot and description; one written without
 * that stream is shown.
 *
 *   node --import ./test/helpers/pg-preload.mjs test/channel-page-hidden-overview.test.js
 */
'use strict';
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

process.env.NODE_ENV = 'test';
// A database of its own when run without test/helpers/pg-preload.mjs (PGlite under DATA_DIR).
process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-channel-hidden-overview-'));
const say = console.log;
console.log = (...a) => { if (!/^\[/.test(String(a[0]))) say(...a); };
console.warn = () => {};

const db = require('../server/db/database');

(async () => {
    await db.initDb();
    await db.getDb().prepare(`INSERT INTO users (id, username, display_name, email, password_hash, role, created_at) OVERRIDING SYSTEM VALUE
        VALUES (62, 'fern', 'Fern', 'fern@x', 'x', 'streamer', '2025-01-01 00:00:00')`).run();
    await db.ensureChannel(62);
    const channel = await db.getChannelByUserId(62);
    const sid = Number((await db.createStream({ user_id: 62, channel_id: channel.id, title: 'Kept private', protocol: 'rtmp' })).lastInsertRowid);
    await db.endStream(sid);
    await db.run("INSERT INTO stream_history (stream_id, kind, at_sec, end_sec, vod_id) VALUES (?, 'part', 0, 600, 91)", [sid]);

    // OpenVibe.Media: the stream's recording is private; the channel's public lists are empty.
    const media = require('../server/media-client');
    media.listVods = async (q = {}) => ({ vods: q.include_private ? [{ id: 91, user_id: 62, stream_id: sid, visibility: 'private', is_public: false, status: 'ready' }] : [], total: 0 });
    media.listClips = async () => ({ clips: [], total: 0 });
    require('../server/media-proxy/lookups').userPastes = async () => ({ pastes: [] });
    require('../server/social/network-follows').followerCount = async () => 0;
    require('../server/social/links').channelSocialLinks = async () => ({ links: [] });

    const hidden = require('../server/media-proxy/hidden-streams');
    const pages = require('../server/seo/pages');
    const read = async () => { pages._clearCache(); hidden._reset(); return pages._pageMeta('/@fern', {}); };

    await db.upsertStreamerOverview(62, { overview: 'Fern talks about PRIVATE MATTERS at home.', sources: JSON.stringify({ memories: 3 }) });
    let meta = await read();
    assert.ok(meta && meta.snapshot.includes('Fern (@fern)'), 'the channel page renders');
    assert.ok(!meta.snapshot.includes('PRIVATE MATTERS'), 'an overview that may tell of a private stream is not in the snapshot');
    assert.ok(!meta.description.includes('PRIVATE MATTERS'), 'nor in the description');
    assert.ok(!meta.snapshot.includes('<h2>AI overview</h2>'));

    // Written from public pastes only, as server/ai/ai-analysis.js writes it now (#1866): a row without that mark may
    // tell of a private paste, so it is withheld too, even when it left the hidden stream out.
    await db.upsertStreamerOverview(62, { overview: 'Fern builds OLD FURNITURE.', sources: JSON.stringify({ pastes: 1, without: [sid] }) });
    meta = await read();
    assert.ok(!meta.snapshot.includes('OLD FURNITURE') && !meta.snapshot.includes('<h2>AI overview</h2>'), 'one not marked public pastes only is withheld');

    await db.upsertStreamerOverview(62, { overview: 'Fern builds furniture.', sources: JSON.stringify({ pastes: 1, public_pastes: true, without: [sid] }) });
    meta = await read();
    assert.ok(meta.snapshot.includes('<h2>AI overview</h2>') && meta.snapshot.includes('Fern builds furniture.'), 'one written without it is shown');

    say('Channel page: the AI overview goes private with a recording and still waits at most LIST_WAIT_MS');
    fs.rmSync(process.env.DATA_DIR, { recursive: true, force: true });
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
