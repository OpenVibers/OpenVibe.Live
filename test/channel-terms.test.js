'use strict';
// Live channel descriptions carry registry terms (plan-link-graph-1218 piece 5): the server-rendered channel
// snapshot links known terms from Network's registry with shared ov-terms and adds DefinedTerm `mentions` JSON-LD,
// a registry outage leaves the bio plain, and the channel feature's browser script links the visible About and stream
// descriptions with the same shared linker (skipping elements already linked), loading /shared/ov-terms.js on demand.
//   node test/channel-terms.test.js
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const http = require('http');

process.env.NODE_ENV = 'test';
const quiet = console.log;
console.log = (...a) => { if (!/^\[/.test(String(a[0]))) quiet(...a); };
console.warn = () => {};
console.error = () => {};

const TERMS = [
    { id: 'wiki', label: 'OpenVibe.Wiki', aliases: ['OpenVibe Wiki'], url: 'https://openvibe.wiki/', summary: 'The OpenVibe wiki', site: 'wiki', kind: 'site' },
];
let termsMode = 'ok';
const termsServer = http.createServer((req, res) => {
    if (req.url === '/api/v1/terms' && termsMode === 'ok') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ version: 't1', terms: TERMS }));
    } else {
        res.writeHead(termsMode === 'ok' ? 404 : 503, { 'content-type': 'application/json' });
        res.end('{}');
    }
});

let failures = 0;
async function check(name, fn) {
    try { await fn(); quiet(`  ✓ ${name}`); }
    catch (e) { failures++; quiet(`  ✗ ${name}\n    ${e.stack}`); }
}

(async () => {
    await new Promise((resolve) => termsServer.listen(0, '127.0.0.1', resolve));
    process.env.OV_NETWORK_INTERNAL_URL = `http://127.0.0.1:${termsServer.address().port}`;

    const db = require('../server/db/database');
    const media = require('../server/media-client');
    media.listVods = async () => ({ vods: [], total: 0 });
    media.listClips = async () => ({ clips: [], total: 0 });
    require('../server/media-proxy/lookups').userPastes = async () => ({ pastes: [], total: 0 });
    const pages = require('../server/seo/pages');
    const linker = require('../server/terms-linker').shared;

    const addUser = async (id, username, bio) => await db.getDb().prepare(
        `INSERT INTO users (id, username, display_name, email, password_hash, role, bio, created_at) OVERRIDING SYSTEM VALUE
         VALUES (?, ?, ?, ?, 'x', 'streamer', ?, '2025-01-01 00:00:00')`).run(id, username, username, `${username}@x`, bio);

    await db.initDb();
    await addUser(3, 'alice', 'I edit OpenVibe.Wiki pages every day.');
    await db.ensureChannel(3);

    await check('the channel snapshot links the bio term and the ProfilePage JSON-LD carries DefinedTerm mentions', async () => {
        const meta = await pages._pageMeta('/@alice');
        assert.ok(meta, 'channel metadata');
        assert.match(meta.snapshot, /<p>I edit <a class="ov-term" href="https:\/\/openvibe\.wiki\/" data-ov-term="wiki"[^>]*>OpenVibe\.Wiki<\/a> pages every day\.<\/p>/);
        const profile = meta.jsonLd.find((n) => n['@type'] === 'ProfilePage');
        assert.deepStrictEqual(profile.mentions, [{ '@type': 'DefinedTerm', name: 'OpenVibe.Wiki', url: 'https://openvibe.wiki/', description: 'The OpenVibe wiki' }]);
        assert.strictEqual(profile.mainEntity.description, 'I edit OpenVibe.Wiki pages every day.', 'the plain description stays plain');
    });

    await check('a registry outage leaves the bio plain and adds no mentions', async () => {
        termsMode = 'fail';
        linker.clear();
        pages._clearCache();
        try {
            const meta = await pages._pageMeta('/@alice');
            assert.ok(meta.snapshot.includes('<p>I edit OpenVibe.Wiki pages every day.</p>'));
            assert.ok(!meta.snapshot.includes('class="ov-term"'));
            const profile = meta.jsonLd.find((n) => n['@type'] === 'ProfilePage');
            assert.strictEqual(Object.hasOwn(profile, 'mentions'), false);
        } finally { termsMode = 'ok'; }
    });

    await check('the channel feature loads channel-terms.js and the browser script links with the shared matcher', async () => {
        const features = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'public', 'features.json'), 'utf8'));
        assert.ok(features.features.channel.js.includes('/js/channel-terms.js'));
        assert.ok(fs.existsSync(path.join(__dirname, '..', 'public', 'js', 'channel-terms.js')));
        const api = require('../public/js/channel-terms.js');

        let compiled = null;
        const linked = [];
        const matcher = { size: 1 };
        const terms = {
            compile: (list, opts) => { compiled = { list, opts }; return matcher; },
            linkDom: (el, opts) => { linked.push({ el, opts }); return [{ id: 'wiki' }]; },
        };
        const bio = { id: 'bio', querySelector: () => null };
        const already = { id: 'already', querySelector: (sel) => sel === 'a.ov-term' ? {} : null };
        const asked = [];
        const doc = {
            getElementById: (id) => id === 'page-channel' ? { id: 'page-channel' } : null,
            querySelector: () => null,
            querySelectorAll: () => [bio, already],
        };
        const win = {
            document: doc,
            OVTerms: terms,
            MutationObserver: class { observe() {} },
            setTimeout: (fn) => { fn(); return 1; },
            fetch: async (url, opts) => {
                asked.push({ url, opts });
                return { ok: true, json: async () => ({ version: 't1', terms: TERMS }) };
            },
        };
        const state = api.start({ window: win, document: doc, root: doc, fetchImpl: win.fetch, registryUrl: 'http://terms.test/api/v1/terms', force: true });
        await state.ready;
        assert.strictEqual(compiled.list.length, 1);
        assert.strictEqual(compiled.opts.version, 't1');
        assert.strictEqual(asked[0].url, 'http://terms.test/api/v1/terms');
        assert.strictEqual(asked[0].opts.credentials, 'omit');
        assert.strictEqual(linked.length, 1, 'the bio is linked and an element already carrying a term link is skipped');
        assert.strictEqual(linked[0].el, bio);
        assert.strictEqual(linked[0].opts.matcher, matcher);

        // The browser asset is fetched on demand when the page has not loaded it yet.
        let script = null;
        const loaded = { compile: () => matcher, linkDom: () => [] };
        const win2 = { document: null };
        const doc2 = {
            createElement: (tag) => ({ tag, src: '' }),
            head: { appendChild: (node) => { script = node; win2.OVTerms = loaded; node.onload(); } },
        };
        win2.document = doc2;
        const pending = api.ensureTerms({ window: win2, document: doc2 });
        assert.strictEqual(await pending, loaded);
        assert.strictEqual(script.src, '/shared/ov-terms.js');
    });

    termsServer.close();
    if (failures) process.exit(1);
})().catch((e) => { console.error(e); termsServer.close(); process.exit(1); });
