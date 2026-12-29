'use strict';

// Regression tests for the on-site docs renderer (server/docs/routes.js).
// Every docs/*.md must render without leaking raw Markdown, heading anchors must match
// GitHub's slugs (links are shared between the site and the repo), and relative links
// must be rewritten to places that exist on the site.

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { _renderMarkdown: render, _rewriteHref: rewriteHref, _slugify: slugify } = require('../server/docs/routes');

// ── Heading slugs (GitHub-compatible) ──
const used = new Set();
assert.strictEqual(slugify('Publishing from a browser', used), 'publishing-from-a-browser');
assert.strictEqual(slugify('Cross-origin (CORS)', used), 'cross-origin-cors');
assert.strictEqual(slugify('VODs & Clips', used), 'vods--clips');
assert.strictEqual(slugify('Publishing from a browser', used), 'publishing-from-a-browser-1', 'duplicate headings get a numeric suffix');
console.log('✅ heading slugs match GitHub');

// ── Link rewriting ──
assert.strictEqual(rewriteHref('broadcasting.md'), '/docs/broadcasting');
assert.strictEqual(rewriteHref('whip.md#publishing-from-a-browser'), '/docs/whip#publishing-from-a-browser');
assert.strictEqual(rewriteHref('../public/whip-publisher.html'), '/whip-publisher.html');
assert.strictEqual(rewriteHref('../SETUP.md'), 'https://github.com/OpenVibers/OpenVibe.Live/blob/main/SETUP.md');
assert.strictEqual(rewriteHref('https://example.com/x'), 'https://example.com/x');
assert.strictEqual(rewriteHref('#endpoint'), '#endpoint');
assert.strictEqual(rewriteHref('/whip-publisher.html'), '/whip-publisher.html');
console.log('✅ relative links rewritten to on-site or GitHub targets');

// ── Inline formatting + escaping ──
const inline = render('Text (CORS `*`) and `fetch()`. **bold**, `code **kept**`, <https://a.b/c>, and <script>x</script>.').html;
assert.ok(inline.includes('(CORS <code>*</code>)'), 'code span with no stray placeholder spaces');
assert.ok(inline.includes('<code>code **kept**</code>'), 'markdown inside code spans is left alone');
assert.ok(inline.includes('<strong>bold</strong>'));
assert.ok(inline.includes('<a href="https://a.b/c">https://a.b/c</a>'), 'autolinks');
assert.ok(inline.includes('&lt;script&gt;x&lt;/script&gt;'), 'raw HTML is escaped, never emitted');
assert.ok(!inline.includes(String.fromCharCode(0)), 'no placeholder bytes leak into output');
console.log('✅ inline formatting and HTML escaping');

// ── Blocks ──
const blocks = render([
    '# Title',
    '',
    '> quoted line one',
    '> quoted line two',
    '',
    '| A | B |',
    '|---|---|',
    '| 1 | `2` |',
    '',
    '1. first',
    '   continued',
    '2. second',
    '',
    '- bullet',
    '',
    '```bash',
    'curl -X POST "<url>"',
    '```',
].join('\n'));
assert.strictEqual(blocks.title, 'Title');
assert.ok(blocks.html.includes('<blockquote><p>quoted line one quoted line two</p></blockquote>'));
assert.ok(blocks.html.includes('<th>A</th>') && blocks.html.includes('<td><code>2</code></td>'), 'tables');
assert.ok(blocks.html.includes('<ol><li>first<br>continued</li><li>second</li></ol>'), 'ordered list with continuation line');
assert.ok(blocks.html.includes('<ul><li>bullet</li></ul>'));
assert.ok(blocks.html.includes('<pre data-lang="bash" tabindex="0"><code>curl -X POST &quot;&lt;url&gt;&quot;</code></pre>'), 'fenced code is escaped verbatim, and reachable by keyboard when it scrolls');
console.log('✅ block elements');

// ── Every shipped doc renders cleanly with the anchors people link to ──
const docsDir = path.join(__dirname, '../docs');
const leakPatterns = [/```/, /\*\*/, /^\s*\|/m, /\]\(/, /^#{1,6} /m];
for (const file of fs.readdirSync(docsDir).filter(f => f.endsWith('.md'))) {
    const result = render(fs.readFileSync(path.join(docsDir, file), 'utf8'));
    assert.ok(result.title, `${file}: has an H1 title`);
    const textOnly = result.html
        .replace(/<pre[\s\S]*?<\/pre>/g, '')
        .replace(/<code>[\s\S]*?<\/code>/g, '')
        .replace(/<[^>]+>/g, '');
    for (const re of leakPatterns) assert.ok(!re.test(textOnly), `${file}: raw markdown leaked (${re})`);
}
const whip = render(fs.readFileSync(path.join(docsDir, 'whip.md'), 'utf8')).html;
assert.ok(whip.includes('id="publishing-from-a-browser"'), 'the browser-publishing anchor that is linked publicly must exist');
assert.ok(whip.includes('href="/whip-publisher.html"'), 'link to the hosted publisher resolves on-site');
console.log('✅ all docs/*.md render without leaking markdown; public anchors present');

// The page shell (the browser check, WS-Q task 3): one canonical URL on the public origin, and an icon
// that exists (it pointed at /assets/favicon.ico, which 404s).
const { _renderPage: renderPage } = require('../server/docs/routes');
const shell = renderPage({ name: 'whip', title: 'WHIP', html: '<p>x</p>', headings: [] });
assert.deepStrictEqual(shell.match(/<link rel="canonical"[^>]*>/g), ['<link rel="canonical" href="https://openvibe.live/docs/whip">']);
assert.ok(renderPage({ name: 'README', title: '', html: '', headings: [] }).includes('<link rel="canonical" href="https://openvibe.live/docs">'), 'the index is /docs');
// The first paragraph is the page's meta description (search results, link previews and AI crawlers).
const described = renderPage({ name: 'go-live-in-your-browser', title: 'Go live', html: '<h1>Go live</h1>\n<p>Start in your <strong>browser</strong> &amp; go.</p><p>later</p>', headings: [] });
assert.ok(described.includes('<meta name="description" content="Start in your browser &amp; go.">'), described.slice(0, 900));
assert.ok(described.includes('<meta property="og:url" content="https://openvibe.live/docs/go-live-in-your-browser">'));
// A shared docs link has the site's card (openvibe-shared/social), not a bare preview.
assert.match(described, /<meta property="og:image" content="https:\/\/openvibe\.live\/shared\/social\/live\.jpg\?v=[0-9a-f]+">/);
assert.ok(described.includes('<meta name="twitter:card" content="summary_large_image">'));
assert.ok(!renderPage({ name: 'x', title: 'X', html: '<h2>no paragraph</h2>', headings: [] }).includes('name="description"'), 'no paragraph, no description');
// The brand family's icon, touch icon and manifest, each at its revision (server/web/brand-family.js).
assert.ok(shell.includes(require('../server/web/brand-family').head()), 'the brand family head');
assert.match(shell, /<link rel="icon" type="image\/svg\+xml" data-ov-icon="live" href="\/shared\/favicon\/live\.svg\?v=[0-9a-f]+">/);
console.log('✅ page shell: canonical and icon');

// Search results: a long heading is the whole <title>, and the description is the first paragraph's sentences up to 160
// characters (the go-live guide's paragraph is 300).
{
    const long = 'A very long first sentence that explains the page in plain words for people who search for it. ' + 'And then more words follow. '.repeat(8);
    const page = renderPage({ name: 'x', title: 'Go live from your browser: no OBS, no downloads, no follower minimum', html: `<p>${long}</p>`, headings: [] });
    assert.ok(page.includes('<title>Go live from your browser: no OBS, no downloads, no follower minimum</title>'), 'a long title has no suffix');
    const d = (/<meta name="description" content="([^"]*)"/.exec(page) || [])[1];
    assert.ok(d.length <= 160 && d.endsWith('.'), `description is whole sentences within 160: ${d}`);
    const short = renderPage({ name: 'y', title: 'WHIP', html: '<p>Short.</p>', headings: [] });
    assert.ok(short.includes('<title>WHIP — OpenVibe.Live Docs</title>') && short.includes('content="Short."'));
    console.log('✅ page shell: search title and description');
}

// AGT-5: a doc's Markdown twin is the file as written, its relative links made absolute (another doc → that doc's twin),
// links inside fenced code left as text; the HTML page names the twin in its head.
{
    const { _twinMarkdown: twin, _renderPage: page } = require('../server/docs/routes');
    const md = twin([
        'See [WHIP](whip.md#publishing-from-a-browser), [the index](README.md), [setup](../SETUP.md "Setup"),',
        '[the publisher](../public/whip-publisher.html), [abs](https://example.com/x.md), [here](#top) and [root](/broadcast).',
        '```md',
        'a [sample](whip.md) in code',
        '```',
        'after [api](api-tokens.md)',
    ].join('\n'));
    assert.ok(md.includes('[WHIP](/docs/whip.md#publishing-from-a-browser)'), 'another doc is its twin, anchor kept');
    assert.ok(md.includes('[the index](/docs.md)'), 'the index is /docs.md');
    assert.ok(md.includes('[setup](https://github.com/OpenVibers/OpenVibe.Live/blob/main/SETUP.md "Setup")'), 'a repo file is on GitHub, its title kept');
    assert.ok(md.includes('[the publisher](/whip-publisher.html)'));
    assert.ok(md.includes('[abs](https://example.com/x.md)') && md.includes('[here](#top)') && md.includes('[root](/broadcast)'), 'absolute links stay');
    assert.ok(md.includes('a [sample](whip.md) in code'), 'a link in a code sample is text');
    assert.ok(md.includes('after [api](/docs/api-tokens.md)'), 'links after a code block are rewritten again');
    const html = page({ name: 'whip', title: 'WHIP', html: '<p>x</p>', headings: [] });
    assert.ok(html.includes('<link rel="alternate" type="text/markdown" href="/docs/whip.md">') && html.includes('<link rel="describedby" href="/llms.txt">'), 'the page names its twin');
    assert.ok(page({ name: 'README', title: 'Docs', html: '<p>x</p>', headings: [] }).includes('href="/docs.md"'), 'the index names /docs.md');
    console.log('✅ docs twins');
}

// A long command or URL in running text breaks anywhere instead of pushing the page sideways on a phone (11-14: /docs/whip
// was 504 px wide at 390, rundown 594); a code block keeps its lines and scrolls inside itself.
{
    const src = fs.readFileSync(path.join(__dirname, '..', 'server', 'docs', 'routes.js'), 'utf8');
    assert.ok(/\n\s*code \{[^}]*overflow-wrap: anywhere;[^}]*\}/.test(src), 'inline code wraps anywhere');
    assert.ok(/pre code \{[^}]*overflow-wrap: normal;[^}]*\}/.test(src), 'a code block keeps its lines');
    console.log('✅ docs inline code wraps on a phone');
}

{
    // An escaped pipe stays in its cell, as on GitHub (12-16, UI note #1404: agent-streams' task row spilled into
    // unlabelled columns, with the slashes showing).
    const { html } = render('| Field | What it is |\n|---|---|\n| `task` | `{ source: codes\\|actor\\|desk }` — what |\n');
    const row = html.split('<tbody>')[1];
    assert.strictEqual((row.match(/<td>/g) || []).length, 2, 'two cells, as the header has');
    assert.ok(row.includes('<code>{ source: codes|actor|desk }</code>'), 'the pipes read as pipes');
    assert.ok(!row.includes('\\|'), 'no slash shows');
    const real = render(fs.readFileSync(path.join(__dirname, '..', 'docs', 'agent-streams.md'), 'utf8')).html;
    for (const t of real.split('<tr>').slice(1)) {
        const n = (t.match(/<t[dh]>/g) || []).length;
        assert.ok(n <= 3, 'no agent-streams row has more cells than its table');
    }
    console.log('✅ docs tables keep an escaped pipe in its cell');
}

console.log('\n✅ All docs renderer tests passed');
