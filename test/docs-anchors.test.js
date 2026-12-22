'use strict';

// Every docs link anchor lands on a real heading (plan card 39, SEARCH-04). A link is judged where it lands, not where
// it is written: it is resolved as a browser resolves it (against /docs/<name> on a page, /docs/<name>.md on a twin;
// queries, trailing slashes, ./ and ../docs/ included), and then its destination decides which headings count:
//   /docs/<name>[/][?…]#x                       the rendered page: the id attributes it actually serves
//   /docs/<name>.md[?…]#x, GitHub docs/<name>.md  the Markdown: GitHub's slugs of each heading's rendered label
// Links to other sites, other repositories or other GitHub refs are not ours to check and are left alone. Links to the
// docs from the rest of the site (the home's broadcast chips, llms.txt, the publisher page, READMEs, code comments)
// go through the same resolver. A renamed heading fails here, not in a reader's tab.

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { _renderMarkdown: render, _renderPage: renderPage, _twinMarkdown: twin } = require('../server/docs/routes');

const ROOT = path.join(__dirname, '..');
const SITE = 'https://openvibe.live';
const REPO_BLOB = 'https://github.com/OpenVibers/OpenVibe.Live/blob/main/';

const pageUrl = (name) => `${SITE}${name === 'README' ? '/docs' : `/docs/${name}`}`;
const twinUrl = (name) => `${SITE}${name === 'README' ? '/docs.md' : `/docs/${name}.md`}`;
const unescape = (s) => String(s).replace(/&quot;/g, '"').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&#39;/g, "'").replace(/&amp;/g, '&');

/**
 * Where a link lands, as { kind, doc, anchor }: kind 'page' (the HTML at /docs/<doc>), 'twin' (/docs/<doc>.md) or
 * 'github' (docs/<doc>.md on this repository's main branch); null for a link with no anchor or one that leaves the docs.
 */
function destination(href, base) {
    let url;
    try { url = new URL(unescape(href), base); } catch { return null; }
    if (url.hash.length < 2 || !/^https?:$/.test(url.protocol)) return null;
    let anchor = url.hash.slice(1);
    try { anchor = decodeURIComponent(anchor); } catch { /* compared as written */ }
    const host = url.hostname.toLowerCase();
    if (host === 'openvibe.live') {
        // Express routes without strict routing, so /docs/whip/ is /docs/whip; the query never picks the page.
        const p = url.pathname.replace(/(.)\/$/, '$1');
        if (p === '/docs') return { kind: 'page', doc: 'README', anchor };
        if (p === '/docs.md') return { kind: 'twin', doc: 'README', anchor };
        const m = p.match(/^\/docs\/(.+)$/);
        if (!m) return null;
        const twinDoc = m[1].match(/^(.+)\.md$/);
        return twinDoc ? { kind: 'twin', doc: twinDoc[1], anchor } : { kind: 'page', doc: m[1], anchor };
    }
    if (host === 'github.com') {
        const m = url.pathname.match(/^\/openvibers\/openvibe\.live\/(?:blob|tree)\/main\/docs\/(.+)$/i);
        if (!m) return null;
        return { kind: 'github', doc: m[1].replace(/\.md$/, ''), anchor };
    }
    return null;
}

/** The character a Markdown character reference names, as CommonMark decodes it: a numeric one that is 0, past
 *  U+10FFFF or a surrogate is U+FFFD (never a throw); a named one this renderer does not know is dropped, as the page does. */
function referenceChar(dec, hex, name) {
    if (name) return ({ amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" })[name] || '';
    const code = dec ? Number(dec) : parseInt(hex, 16);
    return code > 0 && code <= 0x10FFFF && !(code >= 0xD800 && code <= 0xDFFF) ? String.fromCodePoint(code) : '\uFFFD';
}

/** A heading's label as GitHub renders it: code by its characters, a link or image by its text, emphasis dropped,
 *  a character reference (&amp;, &#38;) outside code as the character it names. A reference is text, never syntax:
 *  "&#95;&#95;init&#95;&#95;" is "__init__", not emphasis, so it is held out until the inline structure is read. */
function markdownLabel(src) {
    const codes = [];
    const refs = [];
    return String(src)
        .replace(/(`+)([\s\S]*?[^`])\1(?!`)/g, (_, __, code) => { codes.push(code.trim()); return `\u0000${codes.length - 1}\u0000`; })
        .replace(/&(?:#(\d{1,7})|#[xX]([0-9a-fA-F]{1,6})|([a-zA-Z][a-zA-Z0-9]*));/g, (_, dec, hex, name) => {
            refs.push(referenceChar(dec, hex, name));
            return `\u0001${refs.length - 1}\u0001`;
        })
        .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')
        .replace(/<(https?:\/\/[^>\s]+)>/g, '$1')
        .replace(/<[^>]+>/g, '')
        .replace(/(\*\*|__)(.+?)\1/g, '$2')
        .replace(/(^|[^\w*])[*_]([^*_\s][^*_]*?)[*_](?=[^\w*]|$)/g, '$1$2')
        .replace(/\\([!-/:-@[-`{-~])/g, '$1')
        .replace(/\u0001(\d+)\u0001/g, (_, i) => refs[Number(i)])
        .replace(/\u0000(\d+)\u0000/g, (_, i) => codes[Number(i)])
        .trim();
}

/** GitHub's heading ids for a doc (github-slugger over each ATX heading's rendered label, code fences skipped), in order. */
function githubIds(md) {
    const ids = [];
    const used = new Set();
    let fence = null;
    for (const line of String(md).replace(/\r\n?/g, '\n').split('\n')) {
        const f = line.match(/^ {0,3}(`{3,}|~{3,})/);
        if (f) {
            if (!fence) fence = f[1];
            else if (f[1][0] === fence[0] && f[1].length >= fence.length && /^ {0,3}(`+|~+)\s*$/.test(line)) fence = null;
            continue;
        }
        if (fence) continue;
        const h = line.match(/^ {0,3}#{1,6}[ \t]+(.+?)(?:[ \t]+#+)?[ \t]*$/);
        if (!h) continue;
        const base = markdownLabel(h[1]).toLowerCase().replace(/[^\p{L}\p{M}\p{N}\p{Pc} -]/gu, '').replace(/ /g, '-');
        let id = base;
        for (let n = 1; used.has(id); n++) id = `${base}-${n}`;
        used.add(id);
        ids.push(id);
    }
    return ids;
}

const idsOf = (html) => new Set([...html.matchAll(/\sid="([^"]+)"/g)].map(m => unescape(m[1])));
const headingIdsOf = (html) => [...html.matchAll(/<h[1-6] id="([^"]+)"/g)].map(m => unescape(m[1]));

/** Markdown with fenced and inline code taken out: a link written inside code is text, not a link. */
const outsideCode = (md) => String(md).replace(/^(```|~~~)[^\n]*\n[\s\S]*?^\1[ \t]*$/gm, '').replace(/`[^`\n]+`/g, '');

/** Each doc's anchors by destination: the page's served ids, and GitHub's ids for its Markdown (twin and blob). */
function anchorSets(docs) {
    const sets = { page: {}, twin: {}, github: {} };
    for (const [name, md] of Object.entries(docs)) {
        sets.page[name] = idsOf(renderPage({ name, ...render(md) }));
        sets.twin[name] = sets.github[name] = new Set(githubIds(md));
    }
    return sets;
}

/** A dead link, described by where it is written and where it lands; null when it lands on a heading or leaves the docs. */
function judge(sets, where, href, base) {
    const d = destination(href, base);
    if (!d) return null;
    const ids = sets[d.kind][d.doc];
    if (!ids) return `${where}: ${href} → ${d.kind} ${d.doc}#${d.anchor} (no doc ${d.doc})`;
    return ids.has(d.anchor) ? null : `${where}: ${href} → ${d.kind} ${d.doc}#${d.anchor} (no heading)`;
}

/** Dead anchors across a set of docs (name → Markdown): every link on each rendered page and on each Markdown twin. */
function deadAnchors(docs) {
    const sets = anchorSets(docs);
    const dead = [];
    for (const [name, md] of Object.entries(docs)) {
        const page = renderPage({ name, ...render(md) });
        for (const m of page.matchAll(/\shref="([^"]+)"/g)) dead.push(judge(sets, `/docs/${name}`, m[1], pageUrl(name)));
        const twinText = outsideCode(twin(md));
        const twinLinks = [...twinText.matchAll(/\]\(([^)\s]+)/g), ...twinText.matchAll(/<(https?:\/\/[^>\s]+)>/g)];
        for (const m of twinLinks) dead.push(judge(sets, `/docs/${name}.md`, m[1], twinUrl(name)));
    }
    return { dead: dead.filter(Boolean), sets };
}

// ── docs-anchors::destination-matrix-and-renamed-target ──
// Every way a doc can point at another doc's heading, written on page a, judged on the page and on the twin.
{
    const G = 'https://github.com/OpenVibers/OpenVibe.Live/blob/main/docs/b.md#@';
    const FORMS = [
        // [as written in a.md, as the page serves it → where it lands, as the twin serves it → where it lands]
        ['b.md#@', '/docs/b#@', 'page', '/docs/b.md#@', 'twin'],
        ['./b.md#@', '/docs/b#@', 'page', '/docs/b.md#@', 'twin'],
        ['../docs/b.md#@', '/docs/b#@', 'page', '/docs/b.md#@', 'twin'],
        ['b.md?ref=x#@', '/docs/b?ref=x#@', 'page', '/docs/b.md?ref=x#@', 'twin'],
        ['/docs/b#@', '/docs/b#@', 'page', '/docs/b#@', 'page'],
        ['/docs/b/#@', '/docs/b/#@', 'page', '/docs/b/#@', 'page'],
        ['/docs/b?utm=1#@', '/docs/b?utm=1#@', 'page', '/docs/b?utm=1#@', 'page'],
        ['/docs/b.md#@', '/docs/b.md#@', 'twin', '/docs/b.md#@', 'twin'],
        ['/docs/b.md?x=1#@', '/docs/b.md?x=1#@', 'twin', '/docs/b.md?x=1#@', 'twin'],
        ['https://openvibe.live/docs/b#@', 'https://openvibe.live/docs/b#@', 'page', 'https://openvibe.live/docs/b#@', 'page'],
        ['https://openvibe.live/docs/b/?q=1#@', 'https://openvibe.live/docs/b/?q=1#@', 'page', 'https://openvibe.live/docs/b/?q=1#@', 'page'],
        ['https://openvibe.live/docs/b.md#@', 'https://openvibe.live/docs/b.md#@', 'twin', 'https://openvibe.live/docs/b.md#@', 'twin'],
        [G, G, 'github', G, 'github'],
        ['<https://openvibe.live/docs/b#@>', 'https://openvibe.live/docs/b#@', 'page', 'https://openvibe.live/docs/b#@', 'page'],
        ['<https://openvibe.live/docs/b.md#@>', 'https://openvibe.live/docs/b.md#@', 'twin', 'https://openvibe.live/docs/b.md#@', 'twin'],
    ];
    // Not ours: other sites' and other repositories' docs, and an old commit of this one. Never reported.
    const EXTERNAL = '[n](https://openvibe.network/docs/b#nope) [c](https://github.com/OpenVibers/OpenVibe.Chat/blob/main/docs/b.md#nope) '
        + '[sha](https://github.com/OpenVibers/OpenVibe.Live/blob/0123abc/docs/b.md#nope) [w](https://example.com/docs/b#nope) `[code](b.md#nope)`';
    const link = (form, anchor, i) => (form.startsWith('<') ? form.replace('@', anchor) : `[l${i}](${form.replace('@', anchor)})`);
    const docA = (anchors) => `# A\n\n## Here\n\nSee [top](#here), [index](/docs#start), [index/](/docs/#start), [index twin](/docs.md#start), [readme](README.md#start).\n\n${
        anchors.map(anchor => FORMS.map(([form], i) => link(form, anchor, i)).join(' ')).join('\n\n')}\n\n${EXTERNAL}\n`;
    const docB = (heading) => `# B\n\n## ${heading}\n\n## Set max_bitrate\n\n## The [WHIP](a.md) API\n\nText.\n`;
    const README = '# Docs\n\n## Start\n\nThe index.\n';

    // The renderer's heading ids are GitHub's, made from the rendered label: an underscore stays, a link counts by its text.
    const b = docB('Old name');
    assert.deepStrictEqual(headingIdsOf(render(b).html), ['b', 'old-name', 'set-max_bitrate', 'the-whip-api'], 'page ids from rendered labels');
    assert.deepStrictEqual(githubIds(b), ['b', 'old-name', 'set-max_bitrate', 'the-whip-api'], 'GitHub ids from rendered labels');

    // Every form, to every heading kind: nothing is dead, and nothing external is looked at.
    const valid = deadAnchors({ README, a: docA(['old-name', 'set-max_bitrate', 'the-whip-api']), b });
    assert.deepStrictEqual(valid.dead, [], `valid links reported:\n  ${valid.dead.join('\n  ')}`);

    // The heading is renamed: every form is reported, from the page and from the twin, at the destination it lands on.
    const renamed = deadAnchors({ README, a: docA(['old-name']), b: docB('New name') }).dead;
    const want = FORMS.flatMap(([, pageHref, pageKind, twinHref, twinKind]) => [
        `/docs/a: ${pageHref.replace('@', 'old-name')} → ${pageKind} b#old-name (no heading)`,
        `/docs/a.md: ${twinHref.replace('@', 'old-name')} → ${twinKind} b#old-name (no heading)`,
    ]);
    assert.deepStrictEqual([...renamed].sort(), want.sort(), 'a renamed heading is reported in every form, page and twin');

    // A link to an id only one side has is judged at its destination: the old non-GitHub id is dead on both.
    const stale = deadAnchors({ README, a: '# A\n\n[p](/docs/b#set-maxbitrate) [t](/docs/b.md#set-maxbitrate) [n](c.md#x)\n', b }).dead;
    assert.deepStrictEqual(stale.sort(), [
        '/docs/a.md: /docs/b#set-maxbitrate → page b#set-maxbitrate (no heading)',
        '/docs/a.md: /docs/b.md#set-maxbitrate → twin b#set-maxbitrate (no heading)',
        '/docs/a.md: /docs/c.md#x → twin c#x (no doc c)',
        '/docs/a: /docs/b#set-maxbitrate → page b#set-maxbitrate (no heading)',
        '/docs/a: /docs/b.md#set-maxbitrate → twin b#set-maxbitrate (no heading)',
        '/docs/a: /docs/c#x → page c#x (no doc c)',
    ].sort());
    // A same-document link with a query (?ref=x#here) stays on the document it is written in: the page on the page,
    // the twin on the twin. It is served as written, never sent to GitHub's docs/ folder.
    const same = '# A\n\n## Here\n\nSee [q](?ref=x#here) and [r](?ref=x&y=2#here).\n';
    assert.deepStrictEqual([...render(same).html.matchAll(/<p>[\s\S]*?<\/p>/g)].flatMap(p => [...p[0].matchAll(/href="([^"]+)"/g)].map(m => m[1])),
        ['?ref=x#here', '?ref=x&amp;y=2#here'], 'the page serves a same-document query link as written');
    assert.strictEqual(twin(same), same, 'the twin serves a same-document query link as written');
    assert.deepStrictEqual(deadAnchors({ README, a: same }).dead, [], 'a same-document query link to a real heading is live');
    assert.deepStrictEqual(deadAnchors({ README, a: same.replace('## Here', '## There') }).dead.sort(), [
        '/docs/a.md: ?ref=x#here → twin a#here (no heading)',
        '/docs/a.md: ?ref=x&y=2#here → twin a#here (no heading)',
        '/docs/a: ?ref=x#here → page a#here (no heading)',
        '/docs/a: ?ref=x&amp;y=2#here → page a#here (no heading)',
    ].sort(), 'a same-document query link is judged on the document it is written in');
    console.log(`✅ docs-anchors::destination-matrix-and-renamed-target: ${FORMS.length + 1} link forms land where a browser takes them`);
}

// ── docs-anchors::entity-labels-and-renamed-target ──
// A character reference in a heading is the character it names, as on GitHub, so the id main served stays:
// "VODs &amp; Clips" is "vods--clips" (not "vods-amp-clips"); inside code it is text, as GitHub shows it.
{
    const docB = (heading) => `# B\n\n## ${heading}\n\n## Tips &#38; tricks &#x26; more\n\n## Use \`&amp;\` in a query\n`;
    const b = docB('VODs &amp; Clips');
    const want = ['b', 'vods--clips', 'tips--tricks--more', 'use-amp-in-a-query'];
    assert.deepStrictEqual(headingIdsOf(render(b).html), want, 'page ids decode character references outside code');
    assert.deepStrictEqual(githubIds(b), want, 'GitHub ids decode character references outside code');
    const a = '# A\n\n[v](b.md#vods--clips) [t](./b.md#tips--tricks--more) [c](/docs/b#use-amp-in-a-query) [m](/docs/b.md#vods--clips)\n';
    const README = '# Docs\n';
    assert.deepStrictEqual(deadAnchors({ README, a, b }).dead, [], 'links to entity headings are live');
    assert.deepStrictEqual(deadAnchors({ README, a, b: docB('VODs &amp; Recordings') }).dead.sort(), [
        '/docs/a.md: /docs/b.md#vods--clips → twin b#vods--clips (no heading)',
        '/docs/a.md: /docs/b.md#vods--clips → twin b#vods--clips (no heading)',
        '/docs/a: /docs/b#vods--clips → page b#vods--clips (no heading)',
        '/docs/a: /docs/b.md#vods--clips → twin b#vods--clips (no heading)',
    ].sort(), 'a renamed entity heading is reported on the page and the twin');
    console.log('✅ docs-anchors::entity-labels-and-renamed-target: character references slug as the characters they name');
}

// ── docs-anchors::entities-keep-inline-structure-and-invalid-reference ──
// A character reference is text, never Markdown syntax: "&#95;draft&#95;" shows "_draft_" (no emphasis), so its
// underscores stay in the id GitHub and the page give it. A numeric reference that names no character (0, past U+10FFFF,
// a surrogate) is U+FFFD, which the slug drops: it never throws.
{
    const docB = (heading) => `# B\n\n## ${heading}\n\n## Call &#95;&#95;init&#95;&#95; once\n\n`
        + '## Bad &#9999999; &#0; &#x110000; &#xD800; refs\n\n## Real *emphasis* and &#95;text&#95;\n';
    const b = docB('The &#95;draft&#95; flag');
    const want = ['b', 'the-_draft_-flag', 'call-__init__-once', 'bad-----refs', 'real-emphasis-and-_text_'];
    assert.deepStrictEqual(headingIdsOf(render(b).html), want, 'page ids keep entity-escaped underscores');
    assert.deepStrictEqual(githubIds(b), want, 'GitHub ids keep entity-escaped underscores; an invalid reference does not throw');
    const a = '# A\n\n[d](b.md#the-_draft_-flag) [i](/docs/b#call-__init__-once) [x](/docs/b.md#bad-----refs) '
        + '[r](./b.md#real-emphasis-and-_text_)\n';
    const README = '# Docs\n';
    assert.deepStrictEqual(deadAnchors({ README, a, b }).dead, [], 'links to entity-underscore headings are live');
    assert.deepStrictEqual(deadAnchors({ README, a, b: docB('The &#95;final&#95; flag') }).dead.sort(), [
        '/docs/a.md: /docs/b.md#the-_draft_-flag → twin b#the-_draft_-flag (no heading)',
        '/docs/a: /docs/b#the-_draft_-flag → page b#the-_draft_-flag (no heading)',
    ].sort(), 'a renamed entity-underscore heading is reported on the page and the twin');
    console.log('✅ docs-anchors::entities-keep-inline-structure-and-invalid-reference: references are text, invalid ones are U+FFFD');
}

// ── Every shipped doc: page and twin ──
const docsDir = path.join(ROOT, 'docs');
const docs = {};
for (const file of fs.readdirSync(docsDir).filter(f => f.endsWith('.md'))) {
    docs[file.slice(0, -3)] = fs.readFileSync(path.join(docsDir, file), 'utf8');
}
const { dead, sets } = deadAnchors(docs);
assert.deepStrictEqual(dead, [], `docs links whose anchor is no heading:\n  ${dead.join('\n  ')}`);
// Anchors copied from GitHub work on the site and back: each page's heading ids are GitHub's, in order.
for (const [name, md] of Object.entries(docs)) {
    assert.deepStrictEqual(headingIdsOf(render(md).html), githubIds(md), `docs/${name}.md: page heading ids are GitHub's`);
}
// The anchors linked from outside the site stay (the publisher page, llms.txt and the README point here).
assert.ok(sets.page.whip.has('publishing-from-a-browser'), 'whip keeps #publishing-from-a-browser');
console.log(`✅ ${Object.keys(docs).length} docs: every anchor on each page and each Markdown twin names a real heading`);

// ── Links into the docs from the rest of the site ──
// A URL, a site path (/docs…) or a repository path (docs/…, as READMEs and comments write them) that carries an anchor.
// An ellipsis ends a URL in prose (AGENTS.md writes https://openvibe.live/docs/whip#… for "any anchor").
const STOP = '\\s"\'`<>()\\[\\]{}\\\\|…';
const LINKISH = new RegExp(`https?://[^${STOP}]+|(?<![\\w.\\/~-])(?:\\.{1,2}/)*/?docs(?:\\.md)?(?:[/?][^${STOP}]*)?#[^${STOP}]*`, 'g');
// The renderer's own comments use made-up names (other-doc.md#x) to describe the rewrite rules.
const SKIP = new Set(['server/docs/routes.js']);
function* sourceFiles(dir) {
    for (const entry of fs.readdirSync(path.join(ROOT, dir), { withFileTypes: true })) {
        const rel = `${dir}/${entry.name}`;
        if (entry.isDirectory()) { if (entry.name !== 'node_modules' && entry.name !== 'vendor') yield* sourceFiles(rel); }
        else if (/\.(?:html|js|json|txt|md)$/.test(entry.name) && !SKIP.has(rel)) yield rel;
    }
}
/** The links into the docs a file's text holds, each resolved: a site path on the site, a repository path on GitHub. */
function docLinksIn(text) {
    const out = [];
    for (const m of String(text).matchAll(LINKISH)) {
        const href = m[0].replace(/[.,;:!?*]+$/, '');
        const base = /^(?:https?:|\/)/.test(href) ? `${SITE}/` : REPO_BLOB;
        if (destination(href, base)) out.push({ href, base });
    }
    return out;
}
// The scan's own matrix: what counts as a link into the docs, and what is someone else's.
assert.deepStrictEqual(docLinksIn([
    'href="/docs/whip#a" `${b}/docs/whip/?x=1#a` (docs/whip.md#a) see ./docs/whip.md#a. https://openvibe.live/docs.md#a,',
    'https://openvibe.network/docs/whip#a https://github.com/OpenVibers/OpenVibe.Chat/blob/main/docs/whip.md#a /api/docs/x#a docs/whip.md',
].join('\n')).map(l => l.href), ['/docs/whip#a', '/docs/whip/?x=1#a', 'docs/whip.md#a', './docs/whip.md#a', 'https://openvibe.live/docs.md#a']);

const outside = [];
let linked = 0;
for (const rel of [...sourceFiles('public'), ...sourceFiles('server'), ...sourceFiles('scripts'), 'README.md', 'AGENTS.md', 'SETUP.md']) {
    for (const { href, base } of docLinksIn(fs.readFileSync(path.join(ROOT, rel), 'utf8'))) {
        linked++;
        const miss = judge(sets, rel, href, base);
        if (miss) outside.push(miss);
    }
}
assert.ok(linked >= 5, `the scan found the site's docs links (${linked})`);
assert.deepStrictEqual(outside, [], `links into the docs whose anchor is no heading:\n  ${outside.join('\n  ')}`);
console.log(`✅ ${linked} links into the docs from the site, scripts and READMEs name real headings`);
