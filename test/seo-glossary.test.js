'use strict';
// Live's glossary (plan-link-graph-1218 piece 7): the per-site /glossary page built from OpenVibe.Network's term
// registry, with DefinedTerm structured data, sitemap/llms.txt links, a public /api/glossary and a safe fallback when
// the registry is unavailable.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const http = require('http');
const express = require('express');
const vm = require('vm');
const { createGlossary, cleanTerms, isLiveTerm, FALLBACK_TERMS, DEFAULT_SUMMARY, MAX_BODY_BYTES, MAX_TERMS, MAX_LIVE_TERMS } = require('../server/seo/glossary');

// The registry's reply as fetch gives it: a real Response, read through the glossary's bounded body reader.
const registryReply = (doc, init) => new Response(JSON.stringify(doc), { status: 200, headers: { 'content-type': 'application/json' }, ...init });

const PAYLOAD = {
    version: 'v1',
    terms: [
        { id: 'site:live', label: 'OpenVibe.Live', url: 'https://openvibe.live/', summary: 'Live streaming for everyone.', site: 'live', kind: 'site' },
        { id: 'whip', label: 'WHIP ingest', url: 'https://openvibe.live/docs/whip', summary: 'Publish with WHIP.', site: 'live', kind: 'page', sameAs: 'https://www.wikidata.org/wiki/Q1' },
        { id: 'wiki:cloudflare', label: 'Cloudflare Tunnel', url: 'https://openvibe.wiki/wiki/cloudflare-tunnel', summary: 'A tunnel article on Wiki.', site: 'wiki', kind: 'concept' },
        { id: 'bad:url', label: 'Bad URL', url: 'http://openvibe.live/', summary: 'Not https.', site: 'live', kind: 'page' },
        { id: 'bad:host', label: 'Other host', url: 'https://evil.example/', summary: 'Not ours.', site: 'live', kind: 'page' },
        { id: 'bad:port', label: 'Other port', url: 'https://openvibe.live:444/', summary: 'Not the site.', site: 'live', kind: 'page' },
        { id: 'bad:user', label: 'Userinfo', url: 'https://user@openvibe.live/', summary: 'Not the site.', site: 'live', kind: 'page' },
        { id: 'dup', label: 'Duplicate target', url: 'https://openvibe.live/docs/whip', summary: 'Same URL.', site: 'live', kind: 'page' },
    ],
};
assert.strictEqual(isLiveTerm(PAYLOAD.terms[0]), true);
assert.strictEqual(isLiveTerm(PAYLOAD.terms[2]), false, 'Wiki concepts belong to Wiki, not the Live glossary');
assert.strictEqual(isLiveTerm(PAYLOAD.terms[3]), false, 'only https targets');
assert.strictEqual(isLiveTerm(PAYLOAD.terms[4]), false, 'only openvibe.live targets or Live terms');
assert.strictEqual(isLiveTerm(PAYLOAD.terms[5]), false, 'only the default https port');
assert.strictEqual(isLiveTerm(PAYLOAD.terms[6]), false, 'no userinfo in a term URL');
const clean = cleanTerms(PAYLOAD);
assert.deepStrictEqual(clean.map((t) => t.id), ['site:live', 'whip'], 'safe Live terms only, deduped and ordered');
assert.strictEqual(clean.find((t) => t.id === 'whip').sameAs, 'https://www.wikidata.org/wiki/Q1');
const noSummary = cleanTerms({ terms: [{ id: 'no-summary', label: 'No summary', url: 'https://openvibe.live/docs/x', summary: '' }] });
assert.strictEqual(noSummary[0].summary, DEFAULT_SUMMARY, 'a term without a summary gets a plain definition');
const fixedSummary = cleanTerms({ terms: [{ id: 'vods-clips', label: 'VODs and clips', url: 'https://openvibe.live/docs/vods-and-clips', summary: 'Recordings and clips of every stream' }] });
assert.ok(!/every stream/i.test(fixedSummary[0].summary) && /recorded streams \(browser, WHIP, RTMP and JSMPEG\)/.test(fixedSummary[0].summary), 'the registry claim that every stream is recorded is corrected');
const fallbackVods = FALLBACK_TERMS.find((t) => t.id === 'vods-clips');
assert.ok(!/every stream/i.test(fallbackVods.summary) && /recorded streams \(browser, WHIP, RTMP and JSMPEG\)/.test(fallbackVods.summary), 'the fallback does not say every stream is recorded');

(async () => {
    // The registry client caches by TTL and falls back to the curated Live terms if Network is down.
    let calls = 0;
    let now = 1000;
    const g = createGlossary({ fetchImpl: async () => { calls++; return registryReply(PAYLOAD); }, termsUrl: 'https://openvibe.network/api/v1/terms', now: () => now });
    const first = await g.get();
    assert.strictEqual(first.version, 'v1');
    assert.deepStrictEqual(first.terms.map((t) => t.id), ['site:live', 'whip']);
    await g.get();
    assert.strictEqual(calls, 1, 'the registry answer is cached');
    now += 6 * 60 * 1000;
    await g.get();
    assert.strictEqual(calls, 2, 'the cache expires after five minutes');
    let downNow = 5000, downCalls = 0;
    const down = createGlossary({ fetchImpl: async () => { downCalls++; throw new Error('down'); }, termsUrl: 'https://openvibe.network/api/v1/terms', now: () => downNow });
    const fallback = await down.get();
    assert.strictEqual(fallback.fallback, true);
    assert.deepStrictEqual(fallback.terms, FALLBACK_TERMS, 'Network unavailable serves the curated Live terms');
    downNow += 6 * 60 * 1000;
    const retried = await down.get();
    assert.strictEqual(retried.fallback, true);
    assert.strictEqual(downCalls, 2, 'an expired fallback retries the registry once');
    await down.get();
    assert.strictEqual(downCalls, 2, 'after a failed retry the fallback is served without hammering Network');
    const malformed = createGlossary({ fetchImpl: async () => registryReply({ nope: true }), termsUrl: 'https://openvibe.network/api/v1/terms' });
    assert.strictEqual((await malformed.get()).fallback, true, 'a malformed registry answer falls back instead of throwing');

    // The registry reply is bounded before it is parsed or sorted: bytes first, then the term count.
    assert.strictEqual(MAX_BODY_BYTES, 2 * 1024 * 1024);
    assert.strictEqual(MAX_TERMS, 10000);
    const liveTerm = (i) => ({ id: `t${i}`, label: `Term ${String(i).padStart(4, '0')}`, url: `https://openvibe.live/docs/t${i}`, summary: 'A Live page.' });
    const many = cleanTerms({ terms: Array.from({ length: MAX_LIVE_TERMS + 100 }, (_, i) => liveTerm(i)) });
    assert.strictEqual(many.length, MAX_LIVE_TERMS, 'one glossary page lists at most MAX_LIVE_TERMS terms');
    assert.strictEqual(many[0].id, 't0', 'the first registry terms are the ones kept');
    const pastScan = cleanTerms({ terms: [...Array.from({ length: MAX_TERMS }, () => ({ id: 'x', label: 'x', url: 'https://openvibe.wiki/x' })), liveTerm(1)] });
    assert.deepStrictEqual(pastScan, [], 'terms after the first MAX_TERMS are never looked at');

    const LIMIT = 4096; // an ordinary small limit for the test, not the production one
    const bounded = (reply) => createGlossary({ fetchImpl: async () => reply(), termsUrl: 'https://openvibe.network/api/v1/terms', maxBytes: LIMIT });
    let declaredPulls = 0, declaredCancelled = false;
    const declared = bounded(() => new Response(new ReadableStream({
        pull(c) { declaredPulls++; c.enqueue(new Uint8Array(1024)); },
        cancel() { declaredCancelled = true; },
    }), { status: 200, headers: { 'content-length': String(LIMIT + 1) } }));
    assert.strictEqual((await declared.get()).fallback, true, 'a declared body over the limit is refused');
    assert.ok(declaredCancelled && declaredPulls <= 1, `a declared body over the limit is cancelled unread (${declaredPulls} reads)`);
    let pulls = 0, cancelled = false;
    const endless = bounded(() => new Response(new ReadableStream({
        pull(c) { pulls++; c.enqueue(new TextEncoder().encode('{"terms":[' + ' '.repeat(1024))); },
        cancel() { cancelled = true; },
    }), { status: 200 }));
    assert.strictEqual((await endless.get()).fallback, true, 'a streamed body over the limit is refused');
    assert.ok(cancelled && pulls <= Math.ceil(LIMIT / 1024) + 2, `the stream is cancelled at the limit (${pulls} reads)`);
    const fits = bounded(() => registryReply(PAYLOAD));
    assert.strictEqual((await fits.get()).fallback, false, 'an ordinary reply under the limit is used');
    // 10,001 tiny entries fit well under the byte limit, so only the count bound refuses them.
    const tooMany = createGlossary({ fetchImpl: async () => registryReply({ version: 'v2', terms: [...Array.from({ length: MAX_TERMS }, () => 0), liveTerm(1)] }), termsUrl: 'https://openvibe.network/api/v1/terms' });
    assert.strictEqual((await tooMany.get()).fallback, true, 'a registry listing more than MAX_TERMS terms is refused before cleaning and sorting');
    assert.strictEqual((await bounded(() => new Response('{"terms":[', { status: 200 })).get()).fallback, true, 'bad JSON falls back');
    assert.strictEqual((await bounded(() => new Response('[]', { status: 200 })).get()).fallback, true, 'a list instead of a document falls back');
    assert.strictEqual((await bounded(() => ({ ok: true, status: 200, json: async () => PAYLOAD })).get()).fallback, true,
        'a reply without a readable body is refused rather than parsed unbounded');
    // An oversized reply after a good one keeps the last good registry terms, with the usual retry backoff.
    let boundNow = 1000, boundCalls = 0, big = false;
    const lastGoodBound = createGlossary({
        fetchImpl: async () => { boundCalls++; return big ? new Response('x'.repeat(LIMIT + 1), { status: 200 }) : registryReply(PAYLOAD); },
        termsUrl: 'https://openvibe.network/api/v1/terms', maxBytes: LIMIT, now: () => boundNow,
    });
    await lastGoodBound.get();
    big = true;
    boundNow += 6 * 60 * 1000;
    const kept = await lastGoodBound.get();
    assert.deepStrictEqual([kept.fallback, kept.version, kept.terms.map((t) => t.id), boundCalls], [false, 'v1', ['site:live', 'whip'], 2],
        'an oversized reply keeps the last good registry terms');
    await lastGoodBound.get();
    assert.strictEqual(boundCalls, 2, 'and does not fetch again on every page until the backoff ends');

    // A failed retry may back off for the TTL, but it must not serve stale registry terms past 24 hours.
    let staleNow = 1000, staleCalls = 0, staleDown = false;
    const stale = createGlossary({
        fetchImpl: async () => { staleCalls++; if (staleDown) throw new Error('down'); return registryReply(PAYLOAD); },
        termsUrl: 'https://openvibe.network/api/v1/terms', now: () => staleNow,
    });
    await stale.get();
    staleNow += 23 * 60 * 60 * 1000 + 59 * 60 * 1000;
    staleDown = true;
    const lastGood = await stale.get();
    assert.strictEqual(lastGood.fallback, false);
    assert.strictEqual(staleCalls, 2, 'the failed retry sets a backoff');
    staleNow += 2 * 60 * 1000; // 24h 1m since the last good answer, inside the failed retry's TTL
    const expired = await stale.get();
    assert.strictEqual(staleCalls, 3, 'the stale limit is enforced even while the retry backoff runs');
    assert.strictEqual(expired.fallback, true, 'past 24 hours the stale registry terms are replaced by the fallback');

    // The public API route returns the cached Live terms.
    const app = express();
    g.register(app);
    const server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
    try {
        const body = await new Promise((resolve, reject) => {
            http.get(`http://127.0.0.1:${server.address().port}/api/glossary`, (res) => {
                let text = ''; res.on('data', (c) => { text += c; }); res.on('end', () => resolve({ status: res.statusCode, text }));
            }).on('error', reject);
        });
        assert.strictEqual(body.status, 200);
        const json = JSON.parse(body.text);
        assert.strictEqual(json.version, 'v1');
        assert.ok(json.terms.some((t) => t.id === 'whip' && t.url === 'https://openvibe.live/docs/whip'));
    } finally { await new Promise((r) => server.close(r)); }

    // The SSR metadata and page: canonical, DefinedTermSet JSON-LD, term links, no invented wiki term.
    const oldFetch = globalThis.fetch;
    globalThis.fetch = async () => registryReply(PAYLOAD);
    try {
        // A fresh module instance for pages uses the default singleton; reset its cache by re-requiring if needed.
        const glossaryPath = require.resolve('../server/seo/glossary');
        const cached = require.cache[glossaryPath];
        delete require.cache[glossaryPath];
        const pages = require('../server/seo/pages');
        const meta = await pages._pageMeta('/glossary', {});
        assert.strictEqual(meta.canonicalPath, '/glossary');
        assert.match(meta.title, /Glossary/);
        assert.ok(pages.SEO_ROUTE_RE.test('/glossary'), 'glossary is an SEO route, so it has a twin');
        const set = meta.jsonLd.find((n) => n['@type'] === 'DefinedTermSet');
        assert.ok(set && set.hasDefinedTerm && set.hasDefinedTerm.length === 2);
        assert.ok(set.hasDefinedTerm.some((t) => t.name === 'WHIP ingest' && t.sameAs === 'https://www.wikidata.org/wiki/Q1'));
        assert.ok(!JSON.stringify(meta).includes('Cloudflare Tunnel'), 'a non-Live wiki term is not in Live glossary');
        assert.match(meta.snapshot, /href="https:\/\/openvibe\.live\/docs\/whip"/);
        assert.match(meta.snapshot, /<dl class="glossary-list">/);
        if (cached) require.cache[glossaryPath] = cached; else delete require.cache[glossaryPath];
    } finally { globalThis.fetch = oldFetch; }

    // Sitemap and llms.txt link the glossary; the SPA shell has its page/fragment and route.
    const discovery = require('../server/seo/discovery');
    const llms = await discovery.llmsTxt();
    assert.ok(llms.includes('https://openvibe.live/glossary'), 'llms.txt names the glossary');
    const paths = fs.readFileSync(path.join(__dirname, '..', 'server', 'seo', 'discovery.js'), 'utf8');
    assert.ok(paths.includes("['/glossary', 'weekly', 0.5]"), 'the sitemap lists /glossary');
    const features = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'public', 'features.json'), 'utf8'));
    assert.ok(features.features.glossary && features.features.glossary.js.includes('/js/app-glossary.js'));
    assert.ok(features.routes.some((r) => r.path === '^/glossary' && r.features.includes('glossary')), 'the SPA loads the glossary page');
    const pageStatus = fs.readFileSync(path.join(__dirname, '..', 'server', 'web', 'page-status.js'), 'utf8');
    assert.ok(pageStatus.includes("'glossary'"), 'the SPA fallback knows /glossary');
    const footer = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'footer-live.js'), 'utf8');
    assert.ok(footer.includes("url: '/glossary'"), 'the footer links the glossary');
    const client = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'app-glossary.js'), 'utf8');
    assert.ok(client.includes("fetch('/api/glossary'") && client.includes('window.loadGlossaryPage = loadGlossaryPage'), 'the SPA script loads and exposes the glossary loader');
    assert.ok(!client.includes('innerHTML'), 'the glossary builds DOM nodes, never innerHTML');
    const fragment = fs.readFileSync(path.join(__dirname, '..', 'public', 'fragments', 'glossary.html'), 'utf8');
    assert.ok(fragment.includes('id="glossary-list"') && fragment.includes('glossary-page'), 'the glossary fragment has its list target');
    const css = fs.readFileSync(path.join(__dirname, '..', 'public', 'css', 'features', 'glossary.css'), 'utf8');
    assert.ok(css.includes('.glossary-list') && css.includes('@media (max-width: 480px)'), 'the glossary stylesheet lays out cards and phones');
    assert.ok(css.includes('minmax(min(260px, 100%), 1fr)') && css.includes('overflow-wrap: anywhere') && css.includes('min-width: 0'), 'long terms wrap and cannot overflow the page');

    // The client retries after failed visits, rechecks successful visits, and gives summary-less terms a definition.
    const makeNode = (tag) => ({
        tagName: tag, className: '', textContent: '', dataset: {}, children: [],
        appendChild(child) { this.children.push(child); return child; },
        replaceChildren(...nodes) { this.children = nodes; },
    });
    const host = makeNode('div'); host.id = 'glossary-list';
    const document = { getElementById: (id) => (id === 'glossary-list' ? host : null), createElement: makeNode };
    const window = {};
    let fetches = 0;
    let reply = async () => { throw new Error('offline'); };
    vm.runInNewContext(client, { window, document, fetch: () => { fetches++; return reply(); }, Promise, Array, String, Error });
    await window.loadGlossaryPage();
    assert.strictEqual(fetches, 1);
    assert.notStrictEqual(host.dataset.loading, '1');
    reply = async () => ({ ok: false, status: 503 });
    await window.loadGlossaryPage();
    assert.strictEqual(fetches, 2, 'an HTTP failure also retries on the next SPA visit');
    reply = async () => registryReply({ terms: [{ label: 'No summary term', url: 'https://openvibe.live/docs/x', summary: '' }] });
    await window.loadGlossaryPage();
    assert.strictEqual(fetches, 3);
    const dl = host.children.find((c) => c.tagName === 'dl');
    assert.ok(dl && dl.children.length === 1, 'the term is rendered in a definition list');
    const card = dl.children[0];
    const dd = card.children.find((c) => c.tagName === 'dd');
    assert.ok(dd && dd.textContent.length > 0, 'a term without a summary still has a definition');
    reply = async () => registryReply({ terms: [] });
    await window.loadGlossaryPage();
    assert.strictEqual(fetches, 4, 'the next SPA visit rechecks even after a successful load');
    assert.match(host.children[0].textContent, /Try again/);
    reply = async () => registryReply({ terms: [{ label: 'WHIP ingest', url: 'https://openvibe.live/docs/whip', summary: 'Publish with WHIP.' }] });
    await Promise.all([window.loadGlossaryPage(), window.loadGlossaryPage()]);
    assert.strictEqual(fetches, 5, 'a return retries the empty 200 without overlapping requests');
    assert.deepStrictEqual(host.children[0].children.map((item) => item.children[0].children[0].textContent), ['WHIP ingest']);
    reply = async () => registryReply({ terms: [{ label: 'Curated term', url: 'https://openvibe.live/docs/curated' }] });
    await window.loadGlossaryPage();
    assert.strictEqual(fetches, 6, 'a later visit can replace formerly available terms');
    assert.deepStrictEqual(host.children[0].children.map((item) => item.children[0].children[0].textContent), ['Curated term']);

    // Near the 24-hour stale cutoff neither the API nor the page cache may extend terms past it.
    const ctrl = { at: 1000, down: false, calls: 0 };
    const near = createGlossary({
        fetchImpl: async () => { ctrl.calls++; if (ctrl.down) throw new Error('down'); return registryReply(PAYLOAD); },
        termsUrl: 'https://openvibe.network/api/v1/terms', now: () => ctrl.at,
    });
    await near.get();
    ctrl.at += 23 * 60 * 60 * 1000 + 59 * 60 * 1000;
    ctrl.down = true;
    const staleAnswer = await near.get();
    assert.strictEqual(staleAnswer.fallback, false);
    assert.strictEqual(Math.floor(near.cacheTtlMs(staleAnswer) / 1000), 60, 'only the 60 s left before the 24 h cutoff may be cached');
    assert.strictEqual(near.cacheTtlMs({ ...staleAnswer, at: ctrl.at - 24 * 60 * 60 * 1000 }), 0, 'nothing past 24 h is cacheable');
    const nearApp = express();
    near.register(nearApp);
    const nearServer = await new Promise((resolve) => { const s = nearApp.listen(0, '127.0.0.1', () => resolve(s)); });
    try {
        const r = await new Promise((resolve, reject) => {
            http.get(`http://127.0.0.1:${nearServer.address().port}/api/glossary`, (res) => {
                let text = ''; res.on('data', (c) => { text += c; }); res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text }));
            }).on('error', reject);
        });
        assert.strictEqual(r.status, 200);
        assert.strictEqual(r.headers['cache-control'], 'public, max-age=60', 'the API Cache-Control is capped at the 24 h cutoff');
        assert.ok(JSON.parse(r.text).terms.length === 2);
    } finally { await new Promise((r) => nearServer.close(r)); }
    const emptyApp = express();
    const emptyGlossary = createGlossary({ fetchImpl: async () => registryReply({ version: 'v1', terms: [] }), termsUrl: 'https://openvibe.network/api/v1/terms' });
    await emptyGlossary.get();
    emptyGlossary.register(emptyApp);
    const emptyServer = await new Promise((resolve) => { const s = emptyApp.listen(0, '127.0.0.1', () => resolve(s)); });
    try {
        const r = await new Promise((resolve, reject) => {
            http.get(`http://127.0.0.1:${emptyServer.address().port}/api/glossary`, (res) => {
                let text = ''; res.on('data', (c) => { text += c; }); res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text }));
            }).on('error', reject);
        });
        assert.strictEqual(r.status, 200);
        assert.strictEqual(r.headers['cache-control'], 'no-store', 'an empty glossary 200 is not cached');
    } finally { await new Promise((r) => emptyServer.close(r)); }

    // Run the production composition: no injected glossary exports. The only
    // substitutes are the registry response and the wall clock.
    const glossaryPath = require.resolve('../server/seo/glossary');
    const savedGlossary = require.cache[glossaryPath];
    const savedDateNow = Date.now;
    const savedFetch = globalThis.fetch;
    const savedTermsUrl = process.env.LIVE_TERMS_URL;
    const pg = require('../server/seo/pages');
    const assets = require('../server/web/assets');
    const savedCsp = assets.cspReportOnly;
    const agentLayer = require('openvibe-shared/agent-layer');
    const savedMarkdown = agentLayer.markdownTwin;
    const DAY = 24 * 60 * 60 * 1000;
    let clock = 1_000_000;
    let registry = 'full';
    let pageServer;
    let advanceAfterClockRead = false;
    let advanceAfterCsp = false;
    let advanceAfterMarkdown = false;
    let sharedRefresh;
    let upstreamCalls = 0;
    const label = 'Test-only near-cutoff glossary term';
    const request = (route, headers, method = 'GET') => new Promise((resolve, reject) => {
        // Send the path as written; the URL-string overload silently normalizes dot segments.
        const req = http.request({ hostname: '127.0.0.1', port: pageServer.address().port, path: route, headers, method, agent: false }, (res) => {
            let text = '';
            res.on('data', (c) => { text += c; });
            res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text }));
        }).on('error', reject);
        req.setTimeout(10000, () => req.destroy(new Error('glossary fixture timed out: ' + route)));
        req.end();
    });
    try {
        Date.now = () => {
            const at = clock;
            if (advanceAfterClockRead) {
                advanceAfterClockRead = false;
                clock += 2;
            }
            return at;
        };
        assets.cspReportOnly = (html) => {
            const result = savedCsp(html);
            if (advanceAfterCsp && html.includes(label)) {
                advanceAfterCsp = false;
                clock += 2; // body is rendered; cross the cutoff before the route sends it
            }
            return result;
        };
        agentLayer.markdownTwin = (...args) => {
            const result = savedMarkdown(...args);
            if (advanceAfterMarkdown && result.includes(label)) {
                advanceAfterMarkdown = false;
                clock += 2;
            }
            return result;
        };
        process.env.LIVE_TERMS_URL = 'https://registry.fixture.invalid/api/v1/terms';
        globalThis.fetch = async (url) => {
            assert.strictEqual(String(url), process.env.LIVE_TERMS_URL, 'only the test registry is read');
            upstreamCalls++;
            if (registry === 'down') {
                if (sharedRefresh) {
                    await sharedRefresh.gate;
                    // The failure handler reads cutoff - 1 once and returns
                    // the old data; both subscribers reach the response after expiry.
                    advanceAfterClockRead = true;
                }
                throw new Error('test registry unavailable');
            }
            const terms = registry === 'full' ? [{ id: 'fixture-cutoff', label, summary: 'A fictional term.', url: 'https://openvibe.live/docs/fixture' }] : [];
            return registryReply({ version: 'fixture', terms });
        };
        delete require.cache[glossaryPath];
        pg._clearCache();
        const pageApp = express();
        pageApp.use((req, _res, next) => {
            if (req.headers['x-fixture-signed-in']) req.liveIdentity = { sub: 'fixture-user' };
            if (sharedRefresh && req.path === '/api/glossary' && ++sharedRefresh.requests === 2) {
                setImmediate(sharedRefresh.release);
            }
            next();
        });
        require('../server/seo').register(pageApp);
        const descriptor = require('../server/agent-descriptor');
        agentLayer.mount(pageApp, {
            descriptor, render: require('../server/agent-pages').createAgentPages().renderPublicPage,
        });
        pageServer = await new Promise((resolve) => { const s = pageApp.listen(0, '127.0.0.1', () => resolve(s)); });
        const seed = await request('/api/glossary');
        assert.strictEqual(seed.status, 200);
        assert.strictEqual(JSON.parse(seed.text).terms[0].label, label);

        registry = 'down';
        clock += 24 * 60 * 60 * 1000 - 1000;
        const oneSecond = await request('/api/glossary');
        assert.strictEqual(oneSecond.headers['cache-control'], 'public, max-age=1');
        const freshSsr = await request('/glossary');
        assert.strictEqual(freshSsr.status, 200);
        assert.match(freshSsr.text, /DefinedTermSet/);
        assert.ok(freshSsr.text.includes(label), 'an unexpired registry term is still crawlable');
        assert.strictEqual(freshSsr.headers['cache-control'], 'public, max-age=1, must-revalidate',
            'fresh SSR uses the actual production singleton cutoff just like the API');
        const twinRoutes = [
            ['/glossary.md', {}, 'public'],
            ['/glossary?format=markdown', {}, 'public'],
            ['/glossary', { Accept: 'text/markdown' }, 'private'],
            ['/glossary/?format=markdown', {}, 'public'],
            ['/glossary//?format=markdown', {}, 'public'],
            ['/glossary//', { Accept: 'text/markdown' }, 'private'],
            ['/glossary/.md', {}, 'public'],
            ['/glossary//.md', {}, 'public'],
            ['/glossary/./.md', {}, 'public'],
        ];
        const head = await request('/glossary', undefined, 'HEAD');
        assert.deepStrictEqual([head.status, head.text, head.headers['cache-control']], [200, '', 'public, max-age=1, must-revalidate']);
        const twins = await Promise.all(twinRoutes.map(async ([route, headers, scope]) => {
            const twin = await request(route, headers);
            assert.strictEqual(twin.status, 200);
            assert.match(twin.headers['content-type'], /^text\/markdown/);
            assert.match(twin.headers.link, /<\/glossary\.md>; rel="alternate"; type="text\/markdown"/);
            assert.match(twin.headers.link, /<https:\/\/openvibe\.live\/glossary>; rel="canonical"/);
            assert.match(twin.headers.link, /<https:\/\/openvibe\.live\/llms\.txt>; rel="describedby"/);
            assert.strictEqual(twin.headers.vary, 'Accept');
            assert.match(twin.headers.etag, /^W\/"md-/);
            assert.ok(twin.text.includes(label), 'the twin agrees with HTML before cutoff');
            assert.strictEqual(twin.headers['cache-control'], scope + ', max-age=1, must-revalidate',
                route + ' uses the same cutoff as HTML');

            const headTwin = await request(route, headers, 'HEAD');
            assert.deepStrictEqual([headTwin.status, headTwin.text, headTwin.headers['cache-control'], headTwin.headers.link, headTwin.headers.etag],
                [200, '', twin.headers['cache-control'], twin.headers.link, twin.headers.etag]);
            return twin.headers.etag;
        }));
        assert.ok(twins.every((tag) => tag === twins[0]), 'aliases describe the same canonical Markdown bytes');
        const unchangedTwin = await request('/glossary/.md', { 'If-None-Match': twins[0] });
        assert.deepStrictEqual([unchangedTwin.status, unchangedTwin.text], [304, '']);
        const unrelatedTwin = await request('/chat.md');
        assert.strictEqual(unrelatedTwin.headers['cache-control'], 'public, max-age=300', 'Shared still handles non-glossary twins');
        clock += 500;
        const cached = await request('/glossary');
        assert.ok(cached.text.includes(label), 'the last half second can still render the term');
        assert.strictEqual(cached.headers['cache-control'], 'public, max-age=0, must-revalidate',
            'the cached response rounds the remaining age down');
        clock += 500;
        const expired = await request('/glossary');
        assert.strictEqual(expired.status, 200);
        assert.ok(!expired.text.includes(label), 'the cached HTML expires at the same instant as the stale registry terms');
        assert.ok(expired.text.includes(FALLBACK_TERMS[0].label));
        const apiFallback = await request('/api/glossary');
        assert.strictEqual(JSON.parse(apiFallback.text).version, null);
        for (const [index, [route, headers]] of twinRoutes.entries()) {
            const cond = { ...headers, 'If-None-Match': twins[index] };
            const twin = await request(route, cond);
            assert.strictEqual(twin.status, 200, 'the expired representation cannot give its old ETag a 304');
            assert.ok(!twin.text.includes(label) && twin.text.includes('WHIP ingest'));
            const expiredHead = await request(route, cond, 'HEAD');
            assert.deepStrictEqual([expiredHead.status, expiredHead.text, expiredHead.headers.etag], [200, '', twin.headers.etag]);
        }

        registry = 'empty';
        clock += 5 * 60 * 1000; // expire the curated fallback and ask the registry again
        const emptyAtApi = await request('/api/glossary');
        assert.strictEqual(emptyAtApi.headers['cache-control'], 'no-store');
        assert.deepStrictEqual(JSON.parse(emptyAtApi.text).terms, []);
        const emptyAtSsr = await request('/glossary');
        assert.strictEqual(emptyAtSsr.headers['cache-control'], 'public, max-age=0, must-revalidate');
        assert.match(emptyAtSsr.text, /Try again/);

        const seedForBoundary = async () => {
            registry = 'full';
            clock += DAY;
            const cutoff = clock + DAY;
            const seed = await request('/api/glossary');
            assert.strictEqual(JSON.parse(seed.text).terms[0].label, label);
            registry = 'down';
            return cutoff;
        };
        const outcomes = [];
        for (const kind of ['fresh HTML', 'cached HTML', 'signed-in HTML']) {
            const cutoff = await seedForBoundary();
            clock = cutoff - 1000;
            if (kind === 'cached HTML') {
                const warm = await request('/glossary');
                assert.ok(warm.text.includes(label), 'the original registry term warmed the page cache');
                assert.strictEqual(warm.headers['cache-control'], 'public, max-age=1, must-revalidate');
            }
            clock = cutoff - 1;
            advanceAfterCsp = true;
            const r = await request('/glossary', kind === 'signed-in HTML' ? { 'x-fixture-signed-in': '1' } : undefined);
            assert.strictEqual(clock, cutoff + 1, 'the HTML response really crossed the cutoff');
            outcomes.push([kind, r.status, r.text.includes(label), r.text.includes('#fixture-cutoff'),
                r.text.includes('WHIP ingest'), r.headers['cache-control']]);
        }

        for (const [route, headers, scope] of twinRoutes) {
            const cutoff = await seedForBoundary();
            clock = cutoff - 1;
            advanceAfterMarkdown = true;
            const twin = await request(route, headers);
            assert.strictEqual(clock, cutoff + 1, 'the Markdown conversion crossed the cutoff');
            assert.deepStrictEqual([twin.status, twin.text.includes(label), twin.text.includes('WHIP ingest'), twin.headers['cache-control']],
                [200, false, true, scope + ', max-age=0, must-revalidate']);
        }

        const cutoff = await seedForBoundary();
        clock = cutoff - 1;
        let release;
        const gate = new Promise((resolve) => { release = resolve; });
        sharedRefresh = { gate, release, requests: 0 };
        const before = upstreamCalls;
        const api = await Promise.all([request('/api/glossary'), request('/api/glossary')]);
        assert.strictEqual(sharedRefresh.requests, 2);
        assert.strictEqual(upstreamCalls - before, 1, 'both API requests joined the same failed refresh');
        assert.strictEqual(clock, cutoff + 1, 'the API response really crossed the cutoff');
        for (const r of api) {
            const result = JSON.parse(r.text);
            outcomes.push(['shared-refresh API', r.status, result.version, result.terms.some((t) => t.id === 'fixture-cutoff'),
                result.terms.some((t) => t.id === 'whip'), r.headers['cache-control']]);
        }
        assert.deepStrictEqual(outcomes, [
            ['fresh HTML', 200, false, false, true, 'public, max-age=0, must-revalidate'],
            ['cached HTML', 200, false, false, true, 'public, max-age=300, must-revalidate'],
            ['signed-in HTML', 200, false, false, true, 'no-store'],
            ['shared-refresh API', 200, null, false, true, 'no-store'],
            ['shared-refresh API', 200, null, false, true, 'no-store'],
        ], 'expired registry terms and their structured data are never emitted');
    } finally {
        if (pageServer) await new Promise((r) => pageServer.close(r));
        Date.now = savedDateNow;
        assets.cspReportOnly = savedCsp;
        agentLayer.markdownTwin = savedMarkdown;
        globalThis.fetch = savedFetch;
        if (savedTermsUrl === undefined) delete process.env.LIVE_TERMS_URL;
        else process.env.LIVE_TERMS_URL = savedTermsUrl;
        pg._clearCache();
        if (savedGlossary) require.cache[glossaryPath] = savedGlossary;
        else delete require.cache[glossaryPath];
    }
    console.log('seo glossary: registry terms, DefinedTerm metadata, public API, llms/sitemap/footer and SPA wiring pass');
})().catch((e) => { console.error(e); process.exit(1); });
