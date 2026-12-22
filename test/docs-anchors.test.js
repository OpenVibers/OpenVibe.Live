'use strict';

// Every docs link anchor lands on a real heading (plan card 39, SEARCH-04): a link such as /docs/whip#x,
// whip.md#x or #x must name a heading id on that doc, both on the rendered page /docs/<name> (its table of
// contents included) and on its Markdown twin /docs/<name>.md, whose anchors follow the same GitHub slugs.
// Links to the docs from the rest of the site (the home's broadcast chips, llms.txt, the publisher page,
// READMEs and code comments) are held to the same rule. A renamed heading fails here, not in a reader's tab.

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { _renderMarkdown: render, _renderPage: renderPage, _twinMarkdown: twin } = require('../server/docs/routes');

const ROOT = path.join(__dirname, '..');
const GITHUB_DOCS = 'https://github.com/OpenVibers/OpenVibe.Live/blob/main/docs/';

const idsOf = (html) => new Set([...html.matchAll(/\sid="([^"]+)"/g)].map(m => m[1]));

/** The doc and anchor a link points at, or null when it is not an anchored link to a doc. */
function anchorTarget(href, fromDoc) {
    const raw = String(href).replace(/&amp;/g, '&');
    const hash = raw.indexOf('#');
    if (hash < 0) return null;
    const target = raw.slice(0, hash);
    let anchor = raw.slice(hash + 1);
    try { anchor = decodeURIComponent(anchor); } catch { /* compared as written */ }
    if (target === '') return { doc: fromDoc, anchor };
    let rest = target;
    if (rest.startsWith(GITHUB_DOCS)) return { doc: rest.slice(GITHUB_DOCS.length).replace(/\.md$/, ''), anchor };
    rest = rest.replace(/^https?:\/\/openvibe\.live(?=\/)/i, '');
    if (/^\/docs(?:\.md)?$/.test(rest)) return { doc: 'README', anchor };
    const onSite = rest.match(/^\/docs\/([a-z0-9-]+)(?:\.md)?$/i);
    if (onSite) return { doc: onSite[1], anchor };
    const relative = rest.match(/^(?:\.\/)?([a-z0-9-]+)\.md$/i);
    if (relative) return { doc: relative[1], anchor };
    return null;
}

/** Markdown with fenced and inline code taken out: a link written inside code is text, not a link. */
const outsideCode = (md) => String(md).replace(/^(```|~~~)[^\n]*\n[\s\S]*?^\1[ \t]*$/gm, '').replace(/`[^`\n]+`/g, '');

/**
 * Dead anchors across a set of docs (name → Markdown): on each rendered page (headings, table of contents and
 * links) and on each Markdown twin, a link whose doc does not exist or whose anchor is no heading id there.
 */
function deadAnchors(docs) {
    const pageIds = {};
    const twinIds = {};
    for (const [name, md] of Object.entries(docs)) {
        pageIds[name] = idsOf(render(md).html);
        twinIds[name] = idsOf(render(twin(md)).html);
    }
    const dead = [];
    const check = (where, ids, href, fromDoc) => {
        const t = anchorTarget(href, fromDoc);
        if (!t) return;
        if (!ids[t.doc]) dead.push(`${where}: ${href} (no doc ${t.doc})`);
        else if (!ids[t.doc].has(t.anchor)) dead.push(`${where}: ${href} (no heading #${t.anchor} in ${t.doc})`);
    };
    for (const [name, md] of Object.entries(docs)) {
        const page = renderPage({ name, ...render(md) });
        for (const m of page.matchAll(/\shref="([^"]+)"/g)) check(`/docs/${name}`, pageIds, m[1], name);
        for (const m of outsideCode(twin(md)).matchAll(/\]\(([^)\s]+)/g)) check(`/docs/${name}.md`, twinIds, m[1], name);
    }
    return { dead, pageIds };
}

// ── The checker catches what it is for ──
{
    const { dead } = deadAnchors({
        a: '# A\n\n## Real one\n\nSee [ok](#real-one), [gone](#gone), [b](b.md#here), [b2](b.md#nope) and `[code](#not-a-link)`.\n',
        b: '# B\n\n## Here\n\n[back](/docs/a#real-one), [abs](https://openvibe.live/docs/a#missing), [none](c.md#x), [gh](https://github.com/OpenVibers/OpenVibe.Live/blob/main/docs/a.md#nowhere).\n',
    });
    const want = [
        '/docs/a: #gone (no heading #gone in a)',
        '/docs/a: /docs/b#nope (no heading #nope in b)',
        '/docs/a.md: #gone (no heading #gone in a)',
        '/docs/a.md: /docs/b.md#nope (no heading #nope in b)',
        '/docs/b: https://openvibe.live/docs/a#missing (no heading #missing in a)',
        '/docs/b: /docs/c#x (no doc c)',
        '/docs/b: https://github.com/OpenVibers/OpenVibe.Live/blob/main/docs/a.md#nowhere (no heading #nowhere in a)',
        '/docs/b.md: https://openvibe.live/docs/a#missing (no heading #missing in a)',
        '/docs/b.md: /docs/c.md#x (no doc c)',
        '/docs/b.md: https://github.com/OpenVibers/OpenVibe.Live/blob/main/docs/a.md#nowhere (no heading #nowhere in a)',
    ];
    assert.deepStrictEqual(dead.sort(), want.sort(), 'a missing heading or doc is reported on the page and on its twin');
    console.log('✅ the checker reports a dead anchor on the page and on its Markdown twin');
}

// ── Every shipped doc: page and twin ──
const docsDir = path.join(ROOT, 'docs');
const docs = {};
for (const file of fs.readdirSync(docsDir).filter(f => f.endsWith('.md'))) {
    docs[file.slice(0, -3)] = fs.readFileSync(path.join(docsDir, file), 'utf8');
}
const { dead, pageIds } = deadAnchors(docs);
assert.deepStrictEqual(dead, [], `docs links whose anchor is no heading:\n  ${dead.join('\n  ')}`);
// The anchors linked from outside the site stay (the publisher page, llms.txt and the README point here).
assert.ok(pageIds.whip.has('publishing-from-a-browser'), 'whip keeps #publishing-from-a-browser');
console.log(`✅ ${Object.keys(docs).length} docs: every anchor on each page and each Markdown twin names a real heading`);

// ── Links into the docs from the rest of the site ──
const DOC_LINK = /(?<![\w.-])(?:https?:\/\/openvibe\.live)?\/?docs\/([a-z0-9-]+)(?:\.md)?#([\w%-]+)/gi;
// The renderer's own comments use made-up names (other-doc.md#x) to describe the rewrite rules.
const SKIP = new Set(['server/docs/routes.js']);
function* sourceFiles(dir) {
    for (const entry of fs.readdirSync(path.join(ROOT, dir), { withFileTypes: true })) {
        const rel = `${dir}/${entry.name}`;
        if (entry.isDirectory()) { if (entry.name !== 'node_modules' && entry.name !== 'vendor') yield* sourceFiles(rel); }
        else if (/\.(?:html|js|json|txt|md)$/.test(entry.name) && !SKIP.has(rel)) yield rel;
    }
}
const outside = [];
let linked = 0;
for (const rel of [...sourceFiles('public'), ...sourceFiles('server'), ...sourceFiles('scripts'), 'README.md', 'AGENTS.md', 'SETUP.md']) {
    const text = fs.readFileSync(path.join(ROOT, rel), 'utf8');
    for (const m of text.matchAll(DOC_LINK)) {
        linked++;
        let anchor = m[2];
        try { anchor = decodeURIComponent(anchor); } catch { /* as written */ }
        if (!pageIds[m[1]]) outside.push(`${rel}: ${m[0]} (no doc ${m[1]})`);
        else if (!pageIds[m[1]].has(anchor)) outside.push(`${rel}: ${m[0]} (no heading #${anchor})`);
    }
}
assert.ok(linked >= 5, `the scan found the site's docs links (${linked})`);
assert.deepStrictEqual(outside, [], `links into the docs whose anchor is no heading:\n  ${outside.join('\n  ')}`);
console.log(`✅ ${linked} links into the docs from the site, scripts and READMEs name real headings`);
