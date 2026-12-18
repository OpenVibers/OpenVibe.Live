'use strict';
// Feeds on Live's listings (plan seo-agents-1216: RSS and Atom through openvibe-shared/seo.feedXml):
// /feed.xml|.atom (newest Content), /vods/... , /clips/... , /pastes/... and /@<username>/feed.xml|.atom
// (videos, or ?section=clips|clips-taken|pastes). Public finished people's work only; private rows and AI clips
// never enter; pages carry matching feedLinkTags; llms.txt names the feeds; validators/ETags/404s behave.
'use strict';
const assert = require('assert');
const http = require('http');
const express = require('express');

const quiet = console.log;
console.log = (...a) => { if (!/^\[/.test(String(a[0]))) quiet(...a); };
console.warn = () => {};
console.error = () => {};

const db = require('../server/db/database');
const media = require('../server/media-client');
const lookups = require('../server/media-proxy/lookups');
const pastesClient = require('../server/pastes-client');

const addUser = async (id, username, display, bio = '') => await db.getDb().prepare(
    `INSERT INTO users (id, username, display_name, email, password_hash, role, bio, created_at) OVERRIDING SYSTEM VALUE
     VALUES (?, ?, ?, ?, 'x', 'streamer', ?, '2025-01-01 00:00:00')`).run(id, username, display, `${username}@x`, bio);
const day = (n) => new Date(Date.UTC(2026, 11, 1 + n)).toISOString().replace('T', ' ').slice(0, 19);
const VODS = [
    { id: 101, user_id: 3, title: 'Build night 101', username: 'alice', display_name: 'Alice', visibility: 'public', is_public: true, status: 'ready', duration_seconds: 3600, created_at: day(17), watch_id: 'aaaaaaaaaaa' },
    { id: 102, user_id: 3, title: 'Build night 102', username: 'alice', display_name: 'Alice', visibility: 'public', is_public: true, status: 'ready', duration_seconds: 1800, created_at: day(16) },
    { id: 199, user_id: 3, title: 'SECRET VOD', visibility: 'private', is_public: false, status: 'ready', duration_seconds: 60, created_at: day(18) },
];
const CLIPS = [
    { id: 201, user_id: 4, channel_user_id: 3, title: 'Bob clipped the saw', username: 'bob', display_name: 'Bob', visibility: 'public', is_public: true, status: 'ready', auto_generated: false, duration_seconds: 20, created_at: day(15), watch_id: 'bbbbbbbbbbb' },
    { id: 202, user_id: 3, channel_user_id: 3, title: 'Chat lost it', visibility: 'public', is_public: true, status: 'ready', auto_generated: true, duration_seconds: 25, created_at: day(14) },
];
const PASTES = [
    { slug: 'alice-note', title: 'Alice notes', username: 'alice', content: 'some code', language: 'js', type: 'text', visibility: 'public', origin: 'user', created_at: day(13) },
    { slug: 'private-note', title: 'SECRET PASTE', username: 'alice', content: 'hidden', visibility: 'private', origin: 'user', created_at: day(12) },
];
const listed = (rows, q) => { const off = Number(q.offset) || 0, lim = Number(q.limit) || 50; return rows.slice(off, off + lim); };
media.listVods = async (q = {}) => {
    const rows = VODS.filter((v) => v.is_public && (q.user_id == null || String(v.user_id) === String(q.user_id)));
    return { vods: listed(rows, q).map((v) => ({ ...v })), total: rows.length };
};
media.listClips = async (q = {}) => {
    const rows = CLIPS.filter((c) => c.is_public
        && (q.user_id == null || String(c.user_id) === String(q.user_id))
        && (q.channel_user_id == null || String(c.channel_user_id) === String(q.channel_user_id))
        && (q.auto_generated == null || Number(c.auto_generated) === Number(q.auto_generated)));
    return { clips: listed(rows, q).map((c) => ({ ...c })), total: rows.length };
};
media.request = async () => { throw new media.MediaApiError('stubbed', 0, null); };
pastesClient.listPastes = async (q = {}) => {
    const rows = PASTES.filter((p) => p.visibility === 'public');
    return { pastes: listed(rows, q).map((p) => ({ ...p })), total: rows.length };
};
pastesClient.request = async () => ({ pastes: PASTES.filter((p) => p.visibility === 'public').map((p) => ({ ...p })), total: 1 });
lookups.userPastes = async () => ({ pastes: PASTES.filter((p) => p.visibility === 'public'), total: 1 });

const seo = require('../server/seo');
const pageStatus = require('../server/web/page-status');
const app = express();
seo.register(app);
const sendShell = require('../server/web/shell').createSendShell({
    shellHtml: seo.shellHtml,
    sendDocument: async () => false,
    assets: { setNoCache: (res) => res.setHeader('Cache-Control', 'no-cache'), cspReportOnly: () => '' },
});
app.get('*', pageStatus.spaFallback((res, urlPath) => sendShell(res, urlPath)));

let base;
const get = (p, headers = {}) => new Promise((resolve, reject) => {
    const req = http.request(base + p, { method: 'GET', headers }, (res) => {
        let body = ''; res.on('data', (c) => { body += c; }); res.on('end', () => resolve({ status: res.statusCode, body, headers: res.headers }));
    });
    req.on('error', reject); req.end();
});
const head = (html) => html.slice(0, html.search(/<\/head>/i));

let failures = 0;
async function check(name, fn) {
    try { await fn(); quiet('  ✓', name); }
    catch (e) { failures++; quiet('  ✗', name, '\n     ', e.stack || e.message); }
}

(async () => {
    await db.initDb();
    await addUser(3, 'alice', 'Alice', 'I stream woodworking.');
    await addUser(4, 'bob', 'Bob');
    await db.ensureChannel(3);
    const server = http.createServer(app).listen(0, '127.0.0.1');
    await new Promise((r) => server.once('listening', r));
    base = `http://127.0.0.1:${server.address().port}`;
    try {
        await check('/feed.xml and /feed.atom list the newest public Content and revalidate with ETag', async () => {
            const rss = await get('/feed.xml');
            assert.strictEqual(rss.status, 200, rss.body);
            assert.match(rss.headers['content-type'], /^application\/rss\+xml/);
            assert.strictEqual(rss.headers['cache-control'], 'public, max-age=300');
            assert.ok(rss.headers.etag);
            assert.match(rss.body, /^<\?xml version="1\.0" encoding="UTF-8"\?>\s*<rss version="2\.0"/);
            assert.ok(rss.body.includes('<title>Build night 101</title>') && rss.body.includes('<title>Bob clipped the saw</title>') && rss.body.includes('<title>Alice notes</title>'));
            assert.ok(rss.body.includes('https://openvibe.video/watch?v=aaaaaaaaaaa'), 'VOD uses its canonical Video watch link');
            assert.ok(rss.body.includes('https://openvibe.community/p/alice-note'), 'paste links canonically to Community');
            for (const hidden of ['SECRET VOD', 'SECRET PASTE', 'Chat lost it']) assert.ok(!rss.body.includes(hidden), `${hidden} stays out`);
            assert.ok(rss.body.indexOf('Build night 101') < rss.body.indexOf('Bob clipped the saw'), 'newest first');
            const r304 = await get('/feed.xml', { 'if-none-match': rss.headers.etag });
            assert.strictEqual(r304.status, 304);
            const a304 = await get('/feed.atom', { 'if-none-match': rss.headers.etag });
            assert.notStrictEqual(a304.status, 304, 'RSS ETag does not match Atom bytes');
            const atom = await get('/feed.atom');
            assert.strictEqual(atom.status, 200);
            assert.match(atom.headers['content-type'], /^application\/atom\+xml/);
            assert.match(atom.body, /^<\?xml version="1\.0" encoding="UTF-8"\?>\s*<feed xmlns="http:\/\/www\.w3\.org\/2005\/Atom"/);
            assert.ok(atom.body.includes('<author><name>OpenVibe.Live</name><uri>https://openvibe.live/</uri></author>'));
            assert.ok(atom.body.includes('<title>Alice notes</title>'));
        });

        await check('/vods, /clips and /pastes feeds keep to their listing and public finished rows', async () => {
            const vods = await get('/vods/feed.xml');
            assert.strictEqual(vods.status, 200);
            assert.ok(vods.body.includes('Build night 101') && vods.body.includes('Build night 102') && !vods.body.includes('SECRET VOD') && !vods.body.includes('Bob clipped'));
            assert.ok(vods.body.includes('https://openvibe.video/watch?v=aaaaaaaaaaa') && vods.body.includes('https://openvibe.video/v/102'));
            const clips = await get('/clips/feed.xml');
            assert.strictEqual(clips.status, 200);
            assert.ok(clips.body.includes('Bob clipped the saw') && !clips.body.includes('Chat lost it'), 'AI clips stay out of the people clips feed');
            assert.ok(clips.body.includes('https://openvibe.video/watch?v=bbbbbbbbbbb'));
            const pastes = await get('/pastes/feed.atom');
            assert.strictEqual(pastes.status, 200);
            assert.ok(pastes.body.includes('Alice notes') && pastes.body.includes('https://openvibe.community/p/alice-note') && !pastes.body.includes('SECRET PASTE'));
        });

        await check('channel feeds cover videos and ?section=clips|clips-taken|pastes; unknown channels 404', async () => {
            const videos = await get('/@alice/feed.xml');
            assert.strictEqual(videos.status, 200, videos.body);
            assert.ok(videos.body.includes('Alice — Videos on OpenVibe.Live') && videos.body.includes('Build night 101') && !videos.body.includes('SECRET VOD'));
            assert.ok(!videos.body.includes('Alice notes'), 'videos feed has no pastes');
            const clips = await get('/@alice/feed.atom?section=clips');
            assert.strictEqual(clips.status, 200, clips.body);
            assert.ok(clips.body.includes('Bob clipped the saw') && !clips.body.includes('Chat lost it'));
            assert.ok(clips.body.includes('<link rel="self" href="https://openvibe.live/@alice/feed.atom?section=clips"/>'));
            const taken = await get('/@bob/feed.xml?section=clips-taken');
            assert.strictEqual(taken.status, 200);
            assert.ok(taken.body.includes('Bob clipped the saw'));
            const pastes = await get('/@alice/feed.xml?section=pastes');
            assert.strictEqual(pastes.status, 200);
            assert.ok(pastes.body.includes('Alice notes') && !pastes.body.includes('SECRET PASTE'));
            assert.strictEqual((await get('/@nobody/feed.xml')).status, 404);
        });

        await check('listing pages carry RSS/Atom alternate links and llms.txt names the feeds', async () => {
            const content = head((await get('/content')).body);
            assert.ok(content.includes('<link rel="alternate" type="application/rss+xml" title="OpenVibe.Live — Content" href="https://openvibe.live/feed.xml">'), content.slice(-500));
            assert.ok(content.includes('<link rel="alternate" type="application/atom+xml" title="OpenVibe.Live — Content" href="https://openvibe.live/feed.atom">'));
            const vods = head((await get('/vods')).body);
            assert.ok(vods.includes('href="https://openvibe.live/vods/feed.xml"') && vods.includes('href="https://openvibe.live/vods/feed.atom"'));
            const clips = head((await get('/clips')).body);
            assert.ok(clips.includes('href="https://openvibe.live/clips/feed.xml"'));
            const pastes = head((await get('/pastes')).body);
            assert.ok(pastes.includes('href="https://openvibe.live/pastes/feed.atom"'));
            const channel = head((await get('/@alice')).body);
            assert.ok(channel.includes('href="https://openvibe.live/@alice/feed.xml"') && channel.includes('href="https://openvibe.live/@alice/feed.atom"'));
            const section = head((await get('/@alice?section=clips')).body);
            assert.ok(section.includes('href="https://openvibe.live/@alice/feed.xml?section=clips"'));
            const llms = (await get('/llms.txt')).body;
            assert.ok(llms.includes('- [Feeds](https://openvibe.live/feed.xml): RSS and Atom (https://openvibe.live/feed.atom)'), llms.slice(-1200));
        });
    } finally {
        server.close();
        const code = failures ? 1 : 0;
        quiet(code ? `\nfeeds: ${failures} check(s) failed` : '\nfeeds: listing RSS/Atom feeds, channel feeds, head links and llms line passed');
        if (globalThis.__ovMediaTestDbClose) await globalThis.__ovMediaTestDbClose();
        process.exit(code);
    }
})().catch((e) => { console.error(e); process.exit(1); });
