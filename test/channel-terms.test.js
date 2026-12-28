'use strict';
// The channel snapshot's bio links registry terms through openvibe-shared's server-side linker (its own test holds the
// rules and the registry handling); this checks only that Live wires it: a public channel's bio links and its ProfilePage
// carries DefinedTerm mentions, never to the channel itself, and a suspended channel's bio stays plain.
//   node test/channel-terms.test.js
const assert = require('assert');
const http = require('http');

process.env.NODE_ENV = 'test';
const quiet = console.log;
console.log = (...a) => { if (!/^\[/.test(String(a[0]))) quiet(...a); };
console.warn = () => {};

let failures = 0;
async function check(name, fn) {
    try { await fn(); quiet(`  ✓ ${name}`); }
    catch (e) { failures++; quiet(`  ✗ ${name}\n    ${e.stack}`); }
}

let terms = [];
const registry = http.createServer((req, res) => {
    if (req.url !== '/api/v1/terms') { res.writeHead(404); return res.end(); }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ version: 't1', count: terms.length, terms }));
});

(async () => {
    await new Promise((resolve) => registry.listen(0, '127.0.0.1', resolve));
    process.env.OV_NETWORK_INTERNAL_URL = `http://127.0.0.1:${registry.address().port}`;
    const db = require('../server/db/database');
    const media = require('../server/media-client');
    media.listVods = async () => ({ vods: [], total: 0 });
    media.listClips = async () => ({ clips: [], total: 0 });
    require('../server/media-proxy/lookups').userPastes = async () => ({ pastes: [], total: 0 });
    const pages = require('../server/seo/pages');

    await db.initDb();
    const addUser = async (id, username, bio, banned) => await db.getDb().prepare(
        `INSERT INTO users (id, username, display_name, email, password_hash, role, bio, is_banned, created_at) OVERRIDING SYSTEM VALUE
         VALUES (?, ?, ?, ?, 'x', 'streamer', ?, ?, '2025-01-01 00:00:00')
         ON CONFLICT (id) DO UPDATE SET username = EXCLUDED.username, bio = EXCLUDED.bio, is_banned = EXCLUDED.is_banned`).run(id, username, username, `${username}@x`, bio, banned ? 1 : 0);
    await addUser(3, 'alice', 'I stream as Alice Live and edit OpenVibe.Wiki pages every day.', false);
    await addUser(4, 'bob', 'I edit OpenVibe.Wiki pages every day.', true);
    terms = [
        { id: 'wiki', label: 'OpenVibe.Wiki', url: 'https://openvibe.wiki/', summary: 'The OpenVibe wiki', site: 'wiki', kind: 'site' },
        { id: 'alice', label: 'Alice Live', url: `${pages.baseUrl()}/@alice`, summary: 'A streamer', site: 'live', kind: 'channel' },
    ];
    if (pages._terms) await pages._terms().refresh();

    await check('a public channel links the bio term, not itself, and its ProfilePage carries the DefinedTerm', async () => {
        const meta = await pages._pageMeta('/@alice');
        assert.match(meta.snapshot, /<p>I stream as Alice Live and edit <a class="ov-term" href="https:\/\/openvibe\.wiki\/" data-ov-term="wiki"[^>]*>OpenVibe\.Wiki<\/a> pages every day\.<\/p>/);
        const profile = meta.jsonLd.find((n) => n['@type'] === 'ProfilePage');
        assert.deepStrictEqual(profile.mentions.map((m) => m.name), ['OpenVibe.Wiki']);
        assert.strictEqual(profile.mainEntity.description, 'I stream as Alice Live and edit OpenVibe.Wiki pages every day.', 'the plain description stays plain');
    });

    await check('a suspended (noindex) channel keeps its bio plain and adds no mentions', async () => {
        const meta = await pages._pageMeta('/@bob');
        assert.ok(meta.snapshot.includes('<p>I edit OpenVibe.Wiki pages every day.</p>'), meta.snapshot);
        assert.strictEqual(Object.hasOwn(meta.jsonLd.find((n) => n['@type'] === 'ProfilePage'), 'mentions'), false);
    });

    if (pages._terms) pages._terms().close();
    registry.close();
    process.exit(failures ? 1 : 0);
})().catch((e) => { console.error(e); registry.close(); process.exit(1); });
