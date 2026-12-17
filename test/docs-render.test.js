'use strict';

// OpenVibe.Live's /docs now runs on openvibe-shared/docs (server/docs/routes.js only configures it).
// Tests: every docs/*.md renders through the shared shell with its navbar/footer, heading anchors stay stable
// (including the ones AGENTS.md and README link to), raw HTML is never emitted, the Markdown twins use the agent
// layer, and the API + /docs.json manifest keep their shapes.
process.env.NODE_ENV = 'test';
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const http = require('http');
const express = require('express');

const docsDir = path.join(__dirname, '../docs');
const docsRoute = require('../server/docs/routes');
const sharedDocs = require('openvibe-shared/docs');

function listen(app) {
    const server = http.createServer(app);
    return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ server, base: `http://127.0.0.1:${server.address().port}` })));
}

(async () => {
    // ── The shared renderer's anchors match GitHub's slugs and stay stable ──
    const used = new Set();
    assert.strictEqual(sharedDocs.slugify('Publishing from a browser', used), 'publishing-from-a-browser');
    assert.strictEqual(sharedDocs.slugify('Cross-origin (CORS)', used), 'cross-origin-cors');
    assert.strictEqual(sharedDocs.slugify('VODs & Clips', used), 'vods--clips');
    assert.strictEqual(sharedDocs.slugify('Publishing from a browser', used), 'publishing-from-a-browser-1', 'duplicate headings get a numeric suffix');
    console.log('✅ heading slugs match GitHub');

    // ── Shared renderer: inline formatting, blocks, tables, escaping ──
    const inline = sharedDocs.renderMarkdown('Text (CORS `*`) and `fetch()`. **bold**, `code **kept**`, <https://a.b/c>, and <script>x</script>.').html;
    assert.ok(inline.includes('(CORS <code>*</code>)'), 'code span with no stray placeholder spaces');
    assert.ok(inline.includes('<code>code **kept**</code>'), 'markdown inside code spans is left alone');
    assert.ok(inline.includes('<strong>bold</strong>'));
    assert.ok(inline.includes('<a href="https://a.b/c" rel="noopener">https://a.b/c</a>'), 'autolinks');
    assert.ok(inline.includes('&lt;script&gt;x&lt;/script&gt;'), 'raw HTML is escaped, never emitted');
    assert.ok(!inline.includes(String.fromCharCode(0)), 'no placeholder bytes leak into output');
    console.log('✅ inline formatting and HTML escaping');

    const blocks = sharedDocs.renderMarkdown([
        '# Title', '',
        '> [!NOTE]', '> quoted line', '',
        '| A | B |', '|---|---|', '| 1 | `2` |', '',
        '1. first', '2. second', '',
        '- bullet', '',
        '```bash', 'curl -X POST "<url>"', '```',
    ].join('\n')).html;
    assert.ok(blocks.includes('<h1 id="title">'));
    assert.ok(blocks.includes('ov-docs-callout--note') && blocks.includes('quoted line'));
    assert.ok(blocks.includes('<th>A</th>') && blocks.includes('<td><code>2</code></td>'), 'tables');
    assert.ok(blocks.includes('<ol><li>first</li><li>second</li></ol>'));
    assert.ok(blocks.includes('<ul><li>bullet</li></ul>'));
    assert.ok(blocks.includes('ovk-snip ov-docs-code') && blocks.includes('data-lang="bash"') && blocks.includes('data-ovk-copy='), 'fenced code has a copy button');
    assert.ok(blocks.includes('<pre tabindex="0"') && blocks.includes('curl -X POST &quot;&lt;url&gt;&quot;'), 'fenced code is escaped verbatim and keyboard reachable');
    console.log('✅ block elements, callouts, code copy buttons');

    // Escaped pipes stay in their cell (agent-streams includes `codes\|actor\|desk`).
    const table = sharedDocs.renderMarkdown('| Field | What it is |\n|---|---|\n| `task` | `{ source: codes\\|actor\\|desk }` — what |\n').html;
    const row = table.split('<tbody>')[1];
    assert.strictEqual((row.match(/<td>/g) || []).length, 2, 'two cells, as the header has');
    assert.ok(row.includes('<code>{ source: codes|actor|desk }</code>'), 'the pipes read as pipes');
    assert.ok(!row.includes('\\|'), 'no slash shows');
    const agentStreams = sharedDocs.renderMarkdown(fs.readFileSync(path.join(docsDir, 'agent-streams.md'), 'utf8'), { slug: 'agent-streams' }).html;
    for (const t of agentStreams.split('<tr>').slice(1)) {
        const n = (t.match(/<t[dh]>/g) || []).length;
        assert.ok(n <= 3, 'no agent-streams row has more cells than its table');
    }
    console.log('✅ docs tables keep an escaped pipe in its cell');

    // ── Mount the whole docs app as server/index.js mounts it (before the agent layer) ──
    const app = express();
    app.use('/shared', require('openvibe-shared/serve').handler());
    const mounted = docsRoute.mount(app);
    assert.ok(mounted && mounted.manifest().count >= 20, 'docs mounted');
    require('openvibe-shared/agent-layer').mount(app, {
        descriptor: require('../server/agent-descriptor'),
        render: require('../server/agent-pages').createAgentPages().renderPublicPage,
    });
    const { server, base } = await listen(app);
    try {
        // Every docs/*.md renders as a shell page (navbar + footer + sidebar + docs styles), never leaks raw Markdown
        // outside code blocks, and carries the answer-first header, canonical URL and TechArticle JSON-LD.
        const files = fs.readdirSync(docsDir).filter((f) => f.endsWith('.md'));
        assert.ok(files.length >= 20, `found ${files.length} docs`);
        const leakPatterns = [/```/, /\*\*/, /^\s*\|/m, /\]\(/, /^#{1,6} /m];
        const pages = new Map();
        for (const file of files) {
            const name = file.slice(0, -3);
            const url = name === 'README' ? '/docs' : `/docs/${name}`;
            const res = await fetch(base + url);
            const html = await res.text();
            pages.set(name, html);
            assert.strictEqual(res.status, 200, `${url} answers 200`);
            assert.match(res.headers.get('content-type'), /^text\/html/, `${url} is HTML`);
            assert.ok(html.includes('id="navbar-mount"') && html.includes('openvibe-navbar'), `${url}: shell navbar present`);
            assert.ok(html.includes('<footer id="ov-footer"'), `${url}: shared footer present`);
            assert.ok(html.includes('class="ov-docs-body"'), `${url}: docs body`);
            assert.match(html, /\/shared\/docs\.css\?v=[0-9a-f]+/, `${url}: docs stylesheet`);
            assert.match(html, /\/shared\/ov-docs\.js\?v=[0-9a-f]+/, `${url}: docs script`);
            assert.ok(html.includes('data-ovk-sidebar') && html.includes('ovk-sidebar-find'), `${url}: grouped sidebar with search`);
            assert.ok(html.includes('ov-docs-crumbs') && html.includes('ov-docs-answer'), `${url}: breadcrumbs and answer first`);
            assert.ok(html.includes('https://openvibe.help/docs') && html.includes('All OpenVibe docs'), `${url}: Help docs link`);
            assert.ok(html.includes('https://openvibe.services') && html.includes('Developer docs'), `${url}: Services link`);
            assert.match(html, /<link rel="canonical" href="https:\/\/openvibe\.live\/docs(?:\/[a-z0-9-]+)?">/, `${url}: canonical`);
            assert.match(html, /<link rel="alternate" type="text\/markdown" href="(\/docs\.md|\/docs\/[a-z0-9-]+\.md)">/, `${url}: Markdown twin named in head`);
            assert.match(html, /<meta name="description" content="[^"]+">/, `${url}: answer description`);
            const ld = JSON.parse((/<script type="application\/ld\+json">([\s\S]*?)<\/script>/.exec(html) || [])[1]);
            assert.equal(ld['@type'], 'TechArticle', `${url}: TechArticle JSON-LD`);
            assert.equal(ld.url, `https://openvibe.live${url}`, `${url}: JSON-LD canonical`);
            assert.ok(ld.description && ld.headline, `${url}: JSON-LD answer and title`);
            assert.ok(html.includes('Updated <time datetime='), `${url}: updated date`);
            assert.ok(html.includes('Edit on GitHub'), `${url}: edit link`);
            assert.ok(!/<script>alert\(/i.test(html), `${url}: no injected script`);
            const textOnly = html
                .replace(/<script[\s\S]*?<\/script>/g, ' ')
                .replace(/<style[\s\S]*?<\/style>/g, ' ')
                .replace(/<pre[\s\S]*?<\/pre>/g, ' ')
                .replace(/<code>[\s\S]*?<\/code>/g, ' ')
                .replace(/<[^>]+>/g, ' ');
            for (const re of leakPatterns) assert.ok(!re.test(textOnly), `${url}: raw markdown leaked (${re})`);
        }
        console.log(`✅ all ${files.length} docs/*.md render through the shell with navbar/footer and no raw Markdown`);

        // ── The anchors AGENTS.md, README and public links use stay stable ──
        const architecture = pages.get('architecture');
        for (const anchor of ['frontend-loading', 'media-outcomes-over-events', 'analytics-adr-021']) {
            assert.ok(architecture.includes(`id="${anchor}"`), `architecture keeps #${anchor}`);
        }
        const whip = pages.get('whip');
        assert.ok(whip.includes('id="publishing-from-a-browser"'), 'whip keeps #publishing-from-a-browser');
        assert.ok(whip.includes('href="/whip-publisher.html"'), 'the hosted publisher link resolves on-site');
        assert.ok(whip.includes('id="whip-ingest-api"'), 'the H1 anchor stays on the page title');
        assert.ok(pages.get('go-live-in-your-browser').includes('id="how-to-go-live-in-your-browser"'));
        assert.ok(pages.get('agent-streams').includes('id="the-publish-ticket"'));
        assert.ok(pages.get('streams-api').includes('id="signing-in"'));
        assert.ok(pages.get('chat-system').includes('id="architecture"'));
        assert.ok(pages.get('dashboard').includes('id="schedule"'));
        console.log('✅ anchors linked from AGENTS.md and README are stable');

        // ── /docs index canonical is /docs, not /docs/README ──
        const index = pages.get('README');
        assert.ok(index.includes('<link rel="canonical" href="https://openvibe.live/docs">'));
        assert.ok(index.includes('<h1 class="ov-docs-title" id="openvibelive-documentation">OpenVibe.Live Documentation</h1>'));
        const readmeAlias = await fetch(`${base}/docs/README`);
        assert.strictEqual(readmeAlias.status, 200);
        assert.ok((await readmeAlias.text()).includes('<link rel="canonical" href="https://openvibe.live/docs">'));

        // ── Short title gets the docs suffix; a long title is the whole title ──
        assert.ok(whip.includes('<title>WHIP Ingest API — OpenVibe.Live Docs</title>'));
        const longTitle = 'Go live from your browser: no OBS, no downloads, no follower minimum';
        const goLive = pages.get('go-live-in-your-browser');
        assert.ok(goLive.includes(`<h1 class="ov-docs-title" id="go-live-from-your-browser-no-obs-no-downloads-no-follower-minimum">${longTitle}</h1>`), 'the long title is whole in the page');
        const pageTitle = (/<title>([^<]*)<\/title>/.exec(goLive) || [])[1];
        assert.ok(pageTitle.startsWith('Go live from your browser') && !pageTitle.includes('OpenVibe.Live Docs'), 'a long title is clipped to 60 characters with no suffix');

        // ── Page shell: canonical, icon through shell and the Live social card ──
        assert.ok(whip.includes('<link rel="icon" type="image/svg+xml" data-ov-icon="live"'));
        assert.match(whip, /<meta property="og:image" content="https:\/\/openvibe\.live\/shared\/social\/live\.jpg\?v=[0-9a-f]+">/);
        assert.ok(whip.includes('<meta name="twitter:card" content="summary_large_image">'));
        console.log('✅ page shell: canonical, icon, social card, titles');

        // ── Markdown twins: agent-layer output with For AI agents, relative links on-site ──
        {
            const res = await fetch(`${base}/docs/whip.md`);
            const text = await res.text();
            assert.strictEqual(res.status, 200);
            assert.match(res.headers.get('content-type'), /^text\/markdown/);
            assert.match(res.headers.get('link'), /\/docs\/whip>; rel="canonical"/);
            assert.match(text, /^---\ntitle: "WHIP Ingest API"\ncanonical: "https:\/\/openvibe\.live\/docs\/whip"\nupdated:/);
            assert.ok(text.includes('# WHIP Ingest API') && text.includes('## Publishing from a browser'));
            assert.ok(text.includes('## For AI agents'));
            assert.ok(text.includes('Cite this page:** [WHIP Ingest API](https://openvibe.live/docs/whip)'));
            assert.ok(text.includes('Docs:** https://openvibe.live/docs'));
            assert.ok(!/<html/i.test(text), 'the twin is Markdown');
            assert.ok(!/\]\((?!https?:|\/|#|mailto:)[^)]+\)/.test(text.replace(/^(```|~~~)[\s\S]*?^\1/gm, '')), 'no relative link is left outside code');
            const indexTwin = await fetch(`${base}/docs.md`);
            assert.strictEqual(indexTwin.status, 200);
            assert.match(indexTwin.headers.get('content-type'), /^text\/markdown/);
            assert.match(indexTwin.headers.get('link'), /\/docs>; rel="canonical"/);
            assert.ok((await indexTwin.text()).includes('# OpenVibe.Live Documentation'));
            const accept = await fetch(`${base}/docs/whip`, { headers: { accept: 'text/markdown' } });
            assert.match(accept.headers.get('content-type'), /^text\/markdown/);
            const missing = await fetch(`${base}/docs/nope.md`);
            assert.deepStrictEqual([missing.status, /markdown/.test(missing.headers.get('content-type'))], [404, true]);
            assert.strictEqual((await fetch(`${base}/docs/..%2Fpackage.md`)).status, 404, 'only a doc');
            assert.strictEqual((await fetch(`${base}/docs/..%2Fpackage`)).status, 404, 'only a doc');
            const page = await fetch(`${base}/docs/whip`);
            assert.match(page.headers.get('link'), /<\/docs\/whip\.md>; rel="alternate"; type="text\/markdown"/, 'the page names its twin');
            assert.match(await page.text(), /<link rel="alternate" type="text\/markdown" href="\/docs\/whip\.md">/);
            const chat = await fetch(`${base}/chat.md`);
            assert.deepStrictEqual([chat.status, /markdown/.test(chat.headers.get('content-type'))], [200, true], '/chat names a twin, so it has one');
            assert.strictEqual((await fetch(`${base}/vod/1.md`)).status, 404);
            console.log('✅ docs twins (agent layer) and /chat.md still answer');
        }

        // ── API + manifest shapes ──
        {
            const listRes = await fetch(`${base}/api/v1/docs`);
            assert.strictEqual(listRes.status, 200);
            assert.equal(listRes.headers.get('access-control-allow-origin'), '*');
            const list = await listRes.json();
            assert.equal(list.site, 'live');
            assert.equal(list.name, 'OpenVibe.Live');
            assert.equal(list.count, files.length);
            assert.equal(list.docs.length, files.length);
            for (const d of list.docs) {
                for (const k of ['slug', 'title', 'answer', 'path', 'updated', 'group']) assert.ok(d[k] != null && d[k] !== '', `${d.slug} has ${k}`);
                assert.match(d.path, /^\/docs(?:\/[a-z0-9-]+)?$/);
            }
            const whipItem = list.docs.find((d) => d.slug === 'whip');
            assert.equal(whipItem.title, 'WHIP Ingest API');
            assert.equal(whipItem.path, '/docs/whip');
            assert.equal(whipItem.group, 'Streaming & APIs');
            assert.ok(whipItem.answer.startsWith('OpenVibe.Live accepts live video over WHIP'));
            assert.ok(whipItem.updated);

            const oneRes = await fetch(`${base}/api/v1/docs/whip`);
            assert.strictEqual(oneRes.status, 200);
            const one = await oneRes.json();
            assert.equal(one.slug, 'whip');
            assert.equal(one.title, 'WHIP Ingest API');
            assert.ok(one.markdown.startsWith('# WHIP Ingest API'));
            assert.ok(one.html.includes('<h1 id="whip-ingest-api">'));
            assert.ok(one.html.includes('<h2 id="publishing-from-a-browser">'));
            assert.equal(one.path, '/docs/whip');
            assert.ok(one.updated && one.group);
            assert.strictEqual((await fetch(`${base}/api/v1/docs/nope`)).status, 404);

            const manRes = await fetch(`${base}/docs.json`);
            assert.strictEqual(manRes.status, 200);
            assert.equal(manRes.headers.get('access-control-allow-origin'), '*');
            assert.match(manRes.headers.get('content-type'), /application\/json/);
            const manifest = await manRes.json();
            assert.equal(manifest.version, 1);
            assert.equal(manifest.id, 'live');
            assert.equal(manifest.name, 'OpenVibe.Live');
            assert.equal(manifest.home, 'https://openvibe.live');
            assert.equal(manifest.docs_url, 'https://openvibe.live/docs');
            assert.equal(manifest.api, 'https://openvibe.live/api/v1/docs');
            assert.equal(manifest.manifest, 'https://openvibe.live/docs.json');
            assert.equal(manifest.count, files.length);
            assert.ok(manifest.updated);
            for (const d of manifest.docs) {
                for (const k of ['slug', 'title', 'answer', 'path', 'url', 'markdown', 'api', 'updated', 'group']) assert.ok(d[k], `manifest ${d.slug} has ${k}`);
            }
            const mwhip = manifest.docs.find((d) => d.slug === 'whip');
            assert.equal(mwhip.url, 'https://openvibe.live/docs/whip');
            assert.equal(mwhip.markdown, 'https://openvibe.live/docs/whip.md');
            assert.equal(mwhip.api, 'https://openvibe.live/api/v1/docs/whip');
            assert.equal(manifest.docs.find((d) => d.slug === 'README').path, '/docs');
            console.log('✅ /api/v1/docs, /api/v1/docs/:slug and /docs.json shapes');
        }

        // ── Search page (local docs render server-side) and the shell's 404 ──
        {
            const res = await fetch(`${base}/docs?q=browser`);
            const html = await res.text();
            assert.strictEqual(res.status, 200);
            assert.ok(html.includes('Go live from your browser') && html.includes('On OpenVibe.Live'), 'local docs search results');
            assert.ok(html.includes('All OpenVibe docs') && html.includes('Developer docs'));
            const missing = await fetch(`${base}/docs/does-not-exist`);
            assert.strictEqual(missing.status, 404);
            const mhtml = await missing.text();
            assert.ok(mhtml.includes('openvibe-navbar') && mhtml.includes('No such doc'), '404 keeps the shell');
            console.log('✅ search page and 404 keep the shell');
        }

        // ── Live's mount options point at the docs folder, the repo and the network search ──
        const opts = docsRoute.options();
        assert.strictEqual(opts.dir, docsRoute.DOCS_DIR);
        assert.equal(opts.site.id, 'live');
        assert.equal(opts.repo.url, 'https://github.com/OpenVibers/OpenVibe.Live');
        assert.ok(opts.groups.every((g) => g.docs && g.docs.length));
        assert.equal(docsRoute.instance(), mounted);
    } finally {
        server.close();
    }
    console.log('\n✅ All docs tests passed');
})().catch((err) => { console.error(err); process.exit(1); });
