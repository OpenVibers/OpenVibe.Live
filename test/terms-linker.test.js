'use strict';
// Live's registry term linker (plan-link-graph-1218 piece 5): links known terms once per ~60 words with shared
// ov-terms, skips quotes, code, links and the page's own subject, caches by registry version, keeps the last good
// matcher after a failed refresh, and leaves text plain when the registry is unavailable.
//   node test/terms-linker.test.js
const assert = require('assert');
const { createTermsLinker } = require('../server/terms-linker');

const TERMS = [
    { id: 'wiki', label: 'OpenVibe.Wiki', aliases: ['OpenVibe Wiki'], url: 'https://openvibe.wiki/', summary: 'The OpenVibe wiki', site: 'wiki', kind: 'site' },
    { id: 'connect', label: 'OpenVibe Connect', aliases: ['Connect'], url: 'https://connect.openvibe.link/', summary: 'Share one port', site: 'connect', kind: 'feature' },
];
const okJson = (body) => ({ status: 200, ok: true, json: async () => body });

let failures = 0;
async function check(name, fn) {
    try { await fn(); console.log(`  ✓ ${name}`); }
    catch (e) { failures++; console.log(`  ✗ ${name}\n    ${e.stack}`); }
}

(async () => {
    await check('a known term links and a blockquote stays verbatim', async () => {
        const calls = [];
        const linker = createTermsLinker({ baseUrl: 'http://terms.test', fetchImpl: async (url) => { calls.push(url); return okJson({ version: 'v1', terms: TERMS }); } });
        const bio = '<p>I edit OpenVibe.Wiki pages every day.</p>';
        const out = await linker.linkHtml(bio);
        assert.strictEqual(out.html, '<p>I edit <a class="ov-term" href="https://openvibe.wiki/" data-ov-term="wiki" data-ov-tip="OpenVibe.Wiki" data-ov-tip-sub="The OpenVibe wiki">OpenVibe.Wiki</a> pages every day.</p>');
        assert.deepStrictEqual(out.mentions.map((t) => t.id), ['wiki']);
        assert.deepStrictEqual(linker.jsonLd(out.mentions), [{ '@type': 'DefinedTerm', name: 'OpenVibe.Wiki', url: 'https://openvibe.wiki/', description: 'The OpenVibe wiki' }]);

        const quote = await linker.linkHtml('<blockquote>OpenVibe.Wiki says hello</blockquote><p>And <code>OpenVibe.Wiki</code>.</p>');
        assert.strictEqual(quote.html, '<blockquote>OpenVibe.Wiki says hello</blockquote><p>And <code>OpenVibe.Wiki</code>.</p>');
        assert.deepStrictEqual(quote.mentions, []);
        const linkedAlready = await linker.linkHtml('<p>See <a href="https://openvibe.wiki/">OpenVibe.Wiki</a>.</p>');
        assert.strictEqual(linkedAlready.html, '<p>See <a href="https://openvibe.wiki/">OpenVibe.Wiki</a>.</p>');
        const self = await linker.linkHtml('<p>This is OpenVibe.Wiki itself.</p>', { self: 'wiki' });
        assert.strictEqual(self.html, '<p>This is OpenVibe.Wiki itself.</p>');
        assert.strictEqual(calls.length, 1, 'the registry is fetched once per version');
    });

    await check('the matcher is cached for the TTL, refreshes after it and keeps the last good copy on failure', async () => {
        let clock = 1_000_000;
        let call = 0;
        const linker = createTermsLinker({
            baseUrl: 'http://terms.test', ttlMs: 1_000, retryMs: 500, now: () => clock,
            fetchImpl: async () => {
                call++;
                if (call === 3) throw new Error('registry down');
                return okJson({ version: `v${call}`, terms: TERMS });
            },
        });
        const first = await linker.linkHtml('<p>I edit OpenVibe.Wiki.</p>');
        assert.match(first.html, /class="ov-term"/);
        await linker.linkHtml('<p>I edit OpenVibe.Wiki.</p>');
        assert.strictEqual(call, 1, 'fresh cache serves without fetching');
        clock += 1_001;
        const refreshed = await linker.linkHtml('<p>I edit OpenVibe.Wiki.</p>');
        assert.match(refreshed.html, /class="ov-term"/);
        assert.strictEqual(call, 2);
        clock += 1_001;
        const stale = await linker.linkHtml('<p>I edit OpenVibe.Wiki.</p>');
        assert.match(stale.html, /class="ov-term"/, 'a failed refresh keeps the last good matcher');
        assert.strictEqual(call, 3);
        clock += 100;
        await linker.linkHtml('<p>I edit OpenVibe.Wiki.</p>');
        assert.strictEqual(call, 3, 'a failure waits for the retry cooldown');
        clock += 500;
        await linker.linkHtml('<p>I edit OpenVibe.Wiki.</p>');
        assert.strictEqual(call, 4);
    });

    await check('a failed first read, a redirect or a malformed document leaves the HTML plain and never throws', async () => {
        for (const fetchImpl of [
            async () => { throw new Error('connection refused'); },
            async () => ({ status: 302, ok: false, json: async () => ({}) }),
            async () => okJson({ version: 'x' }),
        ]) {
            const linker = createTermsLinker({ baseUrl: 'http://terms.test', fetchImpl });
            const out = await linker.linkHtml('<p>I edit OpenVibe.Wiki.</p>');
            assert.strictEqual(out.html, '<p>I edit OpenVibe.Wiki.</p>');
            assert.deepStrictEqual(out.mentions, []);
            assert.deepStrictEqual(linker.jsonLd(out.mentions), []);
        }
    });

    await check('in tests with no configured registry address nothing is fetched', async () => {
        const savedNodeEnv = process.env.NODE_ENV, savedUrl = process.env.OV_NETWORK_INTERNAL_URL;
        process.env.NODE_ENV = 'test';
        delete process.env.OV_NETWORK_INTERNAL_URL;
        try {
            const linker = createTermsLinker({ fetchImpl: async () => { throw new Error('must not fetch'); } });
            const out = await linker.linkHtml('<p>I edit OpenVibe.Wiki.</p>');
            assert.strictEqual(out.html, '<p>I edit OpenVibe.Wiki.</p>');
        } finally {
            process.env.NODE_ENV = savedNodeEnv;
            if (savedUrl === undefined) delete process.env.OV_NETWORK_INTERNAL_URL; else process.env.OV_NETWORK_INTERNAL_URL = savedUrl;
        }
    });

    if (failures) process.exit(1);
})().catch((e) => { console.error(e); process.exit(1); });
