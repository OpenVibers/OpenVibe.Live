'use strict';
/**
 * SEO keywords (M5-1): the public list and utility pages carry the words people actually search
 * ("free VODs", "watch recorded live streams online", "free live chat") in their title and meta
 * description, and the utility pages carry structured data instead of none. A banned channel
 * stays noindex with no live VideoObject, and an unknown channel gets no meta at all.
 *
 * Run through the test runner (ov test test/seo-keywords-rb.test.js), which preloads an
 * isolated per-run database. Standalone against a shared development database this test
 * refuses to write anything (see the guard below).
 */
const assert = require('assert');
process.env.NODE_ENV = 'test';
const quiet = console.log;
console.log = (...a) => { if (!/^\[/.test(String(a[0]))) quiet(...a); };
console.warn = () => {};

const db = require('../server/db/database');
const media = require('../server/media-client');
media.listVods = async () => ({ vods: [], total: 0 });
media.listClips = async () => ({ clips: [], total: 0 });
media.request = async () => { throw new media.MediaApiError('stubbed', 0, null); };

const seoPages = require('../server/seo/pages');
const discovery = require('../server/seo/discovery');

(async () => {
    // Fixture writes only ever land in the runner's isolated per-run database
    // (globalThis.__ovLiveTestDb, set by test/helpers/pg-preload.mjs). Standalone against
    // the shared development database this test must not delete or insert anything.
    if (!globalThis.__ovLiveTestDb) {
        process.stdout.write('seo-keywords-rb: refusing to run without an isolated test database (run via ov test / npm test)\n');
        process.exit(1);
    }
    await db.initDb();
    const raw = db.getDb();
    await raw.prepare(`INSERT INTO users (id, username, display_name, email, password_hash, role, is_banned, created_at) OVERRIDING SYSTEM VALUE
        VALUES (881001, 'm5alice', 'Alice', 'm5alice@x', 'x', 'streamer', 0, '2025-01-01 00:00:00') ON CONFLICT (id) DO NOTHING`).run();
    await raw.prepare(`INSERT INTO users (id, username, display_name, email, password_hash, role, is_banned, created_at) OVERRIDING SYSTEM VALUE
        VALUES (881002, 'm5bannedbob', 'Bob', 'm5bob@x', 'x', 'streamer', 1, '2025-01-01 00:00:00') ON CONFLICT (id) DO NOTHING`).run();
    await db.ensureChannel(881001);
    await db.ensureChannel(881002);

    const meta = async (p) => seoPages._pageMeta(p);

    // List pages: search terms in the title, honest claims in the description.
    const vods = await meta('/vods');
    assert.match(vods.title, /free vods/i, 'vods title carries the search phrase');
    assert.match(vods.description, /watch (recorded|streams)/i, 'vods description says what to do');
    assert.match(vods.description, /free/i, 'vods description says free');
    assert.ok(vods.jsonLd.some((n) => n['@type'] === 'BreadcrumbList'), 'vods keeps its breadcrumbs');

    const clips = await meta('/clips');
    assert.match(clips.title, /clips/i, 'clips title');
    assert.match(clips.description, /free|best moments/i, 'clips description');

    const content = await meta('/content');
    assert.match(content.title, /watch/i, 'content title is an action, not a bare noun');
    assert.match(content.description, /online/i, 'content description');

    // Utility pages: keyword titles and real structured data (were jsonLd: []).
    const chat = await meta('/chat');
    assert.match(chat.title, /free.*chat|chat.*free/i, 'chat title carries free chat');
    assert.ok(chat.jsonLd.length >= 1, 'chat carries JSON-LD');
    assert.strictEqual(chat.robots, 'index,follow');

    const docs = await meta('/documentation');
    assert.match(docs.title, /api/i, 'docs title');
    assert.ok(docs.jsonLd.length >= 1, 'documentation carries JSON-LD');

    const updates = await meta('/updates');
    assert.ok(updates.jsonLd.length >= 1, 'updates carries JSON-LD');

    // Refused callers: a banned channel is noindex and advertises nothing live; an unknown
    // channel (or anyone signed out asking for one) gets no meta leakage at all.
    const banned = await meta('/@m5bannedbob');
    assert.ok(banned, 'banned channel still renders its suspended page');
    assert.strictEqual(banned.robots, 'noindex,follow', 'banned channel is noindex');
    assert.ok(!JSON.stringify(banned.jsonLd).includes('VideoObject'), 'banned channel has no live VideoObject');
    assert.strictEqual(await meta('/@nosuchperson'), null, 'unknown channel: no meta');

    // llms.txt points readers at the sibling sites with descriptive anchors.
    const llms = await discovery.llmsTxt();
    assert.match(llms, /openvibe\.video/, 'llms links the video site');
    assert.match(llms, /upload.*free|free.*upload/i, 'llms says upload free on Video');
    assert.match(llms, /JSMPEG/, 'llms names the JSMPEG path honestly');

    quiet('seo-keywords-rb: all assertions passed');
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
