/**
 * OpenVibe.Live — Docs pages
 *
 * Serves the Markdown files in ./docs as HTML at /docs/<name> (and /docs/<name>.md), so a
 * link such as https://openvibe.live/docs/whip#publishing-from-a-browser works without
 * sending people to GitHub. Heading ids follow GitHub's slug rules, so anchors copied from
 * GitHub keep working here and vice versa.
 *
 * The renderer covers exactly the Markdown subset the docs use — headings, paragraphs,
 * bullet/numbered lists, tables, fenced code, blockquotes, horizontal rules, and inline
 * code / bold / italic / links — with no dependency. Everything is HTML-escaped before
 * any inline formatting is applied, so document text can never inject markup.
 */

const express = require('express');
const fs = require('fs');
const path = require('path');
const cache = require('openvibe-shared/cache-policy');
const agentLayer = require('openvibe-shared/agent-layer');
const social = require('openvibe-shared/social');
const brandFamily = require('../web/brand-family');

const router = express.Router();
// Through OV_APP_ROOT (the `current` release symlink) when set, so doc edits go live without a restart.
const DOCS_DIR = process.env.OV_APP_ROOT ? path.join(process.env.OV_APP_ROOT, 'docs') : path.join(__dirname, '../../docs');
const GITHUB_BLOB = 'https://github.com/OpenVibers/OpenVibe.Live/blob/main';

// ── Helpers ──────────────────────────────────────────────────

function escapeHtml(text) {
    return String(text)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;');
}

// GitHub-style heading anchor (github-slugger): lowercase, drop punctuation but keep "_" and "-", each space a hyphen.
// It is made from the heading's rendered label, as GitHub does: a link in a heading counts by its text, code by its
// characters, so "The [WHIP](whip.md) API" is "the-whip-api" and "`max_bitrate`" is "max_bitrate" on both sites.
function slugify(text, used) {
    const base = String(text)
        .toLowerCase()
        .replace(/[^\p{L}\p{M}\p{N}\p{Pc}\s-]/gu, '')
        .trim()
        // Each space becomes a hyphen — GitHub does not collapse runs, so "VODs & Clips"
        // is "vods--clips" there, and anchors must round-trip between the two.
        .replace(/\s/g, '-');
    let slug = base || 'section';
    let n = 1;
    while (used.has(slug)) slug = `${base}-${n++}`;
    used.add(slug);
    return slug;
}

const unescapeHtml = (text) => String(text)
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&');

// A character reference written in the Markdown (&amp;, &#38;, &#x26;) is the character it names, as on GitHub; any
// other named one is dropped, as the slug always did. So "VODs &amp; Clips" stays "vods--clips", not "vods-amp-clips".
const NAMED_ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
function decodeEntities(text) {
    return text.replace(/&(?:#(\d{1,7})|#[xX]([0-9a-fA-F]{1,6})|([a-zA-Z][a-zA-Z0-9]*));/g, (_, dec, hex, name) => {
        if (name) return NAMED_ENTITIES[name] || '';
        const code = dec ? Number(dec) : parseInt(hex, 16);
        return code > 0 && code <= 0x10FFFF && !(code >= 0xD800 && code <= 0xDFFF) ? String.fromCodePoint(code) : '\uFFFD';
    });
}

/** The text a reader sees for rendered inline HTML: tags dropped, the escapes undone, references decoded outside code. */
function labelOf(html) {
    return String(html).split(/(<code>[\s\S]*?<\/code>)/).map((part, i) => {
        const text = unescapeHtml(part.replace(/<[^>]+>/g, ''));
        return i % 2 ? text : decodeEntities(text);
    }).join('');
}

// Targets that stay as written: absolute URLs, site paths, and same-document links (#x, and ?q or ?q#x, which a browser
// resolves against the document it is on: /docs/<name> on a page, /docs/<name>.md on a twin).
const AS_WRITTEN = /^(?:[a-z][a-z0-9+.-]*:|\/\/|\/|#|\?)/i;

// A relative link to another doc: name.md, ./name.md or ../docs/name.md, with any query and anchor after it.
const LOCAL_DOC = /^(?:\.\/|\.\.\/docs\/)?([a-z0-9-]+)\.md((?:\?[^#]*)?(?:#.*)?)$/i;

/**
 * Rewrite a link target from the Markdown source so it works from /docs/<name>:
 *   other-doc.md#x     → /docs/other-doc#x   (served here; also ./other-doc.md, ../docs/other-doc.md, ?query)
 *   ../public/x.html   → /x.html             (served from the web root)
 *   ../SETUP.md, hardware/README.md, …       → the GitHub blob URL
 * Absolute URLs and same-document links (#x, ?q#x) pass through untouched.
 */
function rewriteHref(href) {
    if (AS_WRITTEN.test(href)) return href;
    const docMatch = href.match(LOCAL_DOC);
    if (docMatch) return `/docs/${docMatch[1]}${docMatch[2]}`;
    const [target, hash] = href.split('#');
    const anchor = hash ? `#${hash}` : '';
    const clean = target.replace(/^\.\//, '');
    const publicMatch = clean.match(/^\.\.\/public\/(.+)$/);
    if (publicMatch) return `/${publicMatch[1]}${anchor}`;
    const repoPath = clean.startsWith('../') ? clean.slice(3) : `docs/${clean}`;
    return `${GITHUB_BLOB}/${repoPath}${anchor}`;
}

/**
 * Inline formatting on already-escaped text. Code spans are lifted out first so that
 * `**`, `*`, `[`, and `<https://…>` inside them are left alone.
 */
function renderInline(escaped) {
    const codes = [];
    let text = escaped.replace(/`([^`]+)`/g, (_, code) => {
        codes.push(`<code>${code}</code>`);
        return `\u0000${codes.length - 1}\u0000`;
    });
    text = text
        .replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (_, label, href) => {
            const target = rewriteHref(href.replace(/&amp;/g, '&'));
            const external = /^https?:\/\//i.test(target) && !target.startsWith('https://openvibe.live');
            return `<a href="${escapeHtml(target)}"${external ? ' rel="noopener"' : ''}>${label}</a>`;
        })
        .replace(/&lt;(https?:\/\/[^\s&]+)&gt;/g, (_, url) => `<a href="${url}">${url}</a>`)
        .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
        .replace(/(^|[\s(])\*([^*\s][^*]*?)\*(?=[\s).,;:!?]|$)/g, '$1<em>$2</em>');
    return text.replace(/\u0000(\d+)\u0000/g, (_, i) => codes[Number(i)]);
}

// Cells split on unescaped pipes only, and a \| in a cell (code spans included) is a literal pipe, as on GitHub
// (12-16, UI note #1404: agent-streams' `codes\|actor\|desk` spilled into unlabelled columns, slashes showing).
function splitTableRow(line) {
    return line.trim().replace(/^\|/, '').replace(/(^|[^\\])\|$/, '$1').split(/(?<!\\)\|/).map(c => c.trim().replace(/\\\|/g, '|'));
}

// ── Block renderer ───────────────────────────────────────────

function renderMarkdown(markdown) {
    const lines = markdown.replace(/\r\n?/g, '\n').split('\n');
    const out = [];
    const usedSlugs = new Set();
    const headings = [];
    let title = null;
    let i = 0;

    const flushParagraph = (buf) => {
        if (buf.length) out.push(`<p>${renderInline(escapeHtml(buf.join(' ')))}</p>`);
        buf.length = 0;
    };

    const para = [];
    while (i < lines.length) {
        const line = lines[i];

        // Fenced code
        const fence = line.match(/^```\s*([\w+-]*)\s*$/);
        if (fence) {
            flushParagraph(para);
            const lang = fence[1];
            const code = [];
            i++;
            while (i < lines.length && !/^```\s*$/.test(lines[i])) code.push(lines[i++]);
            i++; // closing fence
            // tabindex: a code block that scrolls sideways must be reachable by keyboard (axe scrollable-region-focusable).
            out.push(`<pre${lang ? ` data-lang="${escapeHtml(lang)}"` : ''} tabindex="0"><code>${escapeHtml(code.join('\n'))}</code></pre>`);
            continue;
        }

        // Heading
        const heading = line.match(/^(#{1,6})\s+(.+?)\s*#*\s*$/);
        if (heading) {
            flushParagraph(para);
            const level = heading[1].length;
            const html = renderInline(escapeHtml(heading[2]));
            const id = slugify(labelOf(html), usedSlugs);
            if (level === 1 && title === null) title = heading[2];
            if (level === 2) headings.push({ id, text: heading[2] });
            out.push(`<h${level} id="${id}">${html}<a class="anchor" href="#${id}" aria-label="Link to this section">#</a></h${level}>`);
            i++;
            continue;
        }

        // Horizontal rule
        if (/^(?:-{3,}|\*{3,}|_{3,})\s*$/.test(line)) {
            flushParagraph(para);
            out.push('<hr>');
            i++;
            continue;
        }

        // Blockquote
        if (/^>/.test(line)) {
            flushParagraph(para);
            const quote = [];
            while (i < lines.length && /^>/.test(lines[i])) quote.push(lines[i++].replace(/^>\s?/, ''));
            // Blank quote lines separate paragraphs; consecutive lines join.
            const paras = quote.join('\n').split(/\n\s*\n/).map(p => p.replace(/\n/g, ' ').trim()).filter(Boolean);
            out.push(`<blockquote>${paras.map(p => `<p>${renderInline(escapeHtml(p))}</p>`).join('')}</blockquote>`);
            continue;
        }

        // Table: header row followed by a |---| separator
        if (/^\|/.test(line) && i + 1 < lines.length && /^\|?\s*:?-{2,}/.test(lines[i + 1])) {
            flushParagraph(para);
            const header = splitTableRow(line);
            i += 2;
            const rows = [];
            while (i < lines.length && /^\|/.test(lines[i])) rows.push(splitTableRow(lines[i++]));
            const cell = (tag, c) => `<${tag}>${renderInline(escapeHtml(c))}</${tag}>`;
            out.push('<div class="table-wrap"><table>'
                + `<thead><tr>${header.map(c => cell('th', c)).join('')}</tr></thead>`
                + `<tbody>${rows.map(r => `<tr>${r.map(c => cell('td', c)).join('')}</tr>`).join('')}</tbody>`
                + '</table></div>');
            continue;
        }

        // Lists (bulleted or numbered); indented lines continue the current item.
        const listStart = line.match(/^(\s*)([-*+]|\d+[.)])\s+/);
        if (listStart && listStart[1].length === 0) {
            flushParagraph(para);
            const ordered = /\d/.test(listStart[2]);
            const items = [];
            while (i < lines.length) {
                const m = lines[i].match(/^([-*+]|\d+[.)])\s+(.*)$/);
                if (m && (/\d/.test(m[1]) === ordered)) {
                    items.push([m[2]]);
                    i++;
                } else if (items.length && /^\s{2,}\S/.test(lines[i])) {
                    items[items.length - 1].push(lines[i].trim());
                    i++;
                } else {
                    break;
                }
            }
            const tag = ordered ? 'ol' : 'ul';
            out.push(`<${tag}>${items.map(parts => `<li>${parts.map(p => renderInline(escapeHtml(p))).join('<br>')}</li>`).join('')}</${tag}>`);
            continue;
        }

        // Blank line ends a paragraph
        if (!line.trim()) {
            flushParagraph(para);
            i++;
            continue;
        }

        para.push(line.trim());
        i++;
    }
    flushParagraph(para);

    return { html: out.join('\n'), title, headings };
}

// ── Page shell ───────────────────────────────────────────────

// The public origin for canonical URLs: the configured base URL, never a local one (as server/seo/pages.js).
let config = null; try { config = require('../config'); } catch { /* */ }
function publicBase() {
    let b = (config && config.baseUrl) || 'https://openvibe.live';
    if (/localhost|127\.0\.0\.1/.test(b)) b = 'https://openvibe.live';
    return b.replace(/\/+$/, '');
}

/** A search-result summary: the text when it fits 160 characters, else its sentences up to that, else cut at a word. */
function summaryOf(text, max = 160) {
    if (text.length <= max) return text;
    const cut = text.slice(0, max);
    const end = Math.max(cut.lastIndexOf('. '), cut.lastIndexOf('! '), cut.lastIndexOf('? '), cut.endsWith('.') ? max - 1 : -1);
    return end >= 60 ? cut.slice(0, end + 1) : `${cut.slice(0, cut.lastIndexOf(' '))}…`;
}

function renderPage({ name, title, html, headings }) {
    // A long heading is the whole title (search results cut a title near 60 characters, so no suffix after it).
    const pageTitle = title ? (title.length > 45 ? title : `${title} — OpenVibe.Live Docs`) : 'OpenVibe.Live Docs';
    // The first paragraph is the page's summary for search engines and link previews.
    const firstP = /<p>([\s\S]*?)<\/p>/.exec(html);
    const description = firstP ? summaryOf(firstP[1].replace(/<[^>]+>/g, '').replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/\s+/g, ' ').trim()) : '';
    const canonical = `${publicBase()}/docs${name === 'README' ? '' : `/${name}`}`;
    // The page says what it is, which site it belongs to and where it sits (the owner, 12-27: pages say what they belong to).
    const seo = require('openvibe-shared/seo');
    const graph = { '@context': 'https://schema.org', '@graph': [
        seo.jsonLd.organization(),
        seo.jsonLd.website({ name: 'OpenVibe.Live', url: `${publicBase()}/`, description: 'Go live, watch streams' }),
        seo.jsonLd.webPage({ name: title || 'OpenVibe.Live Docs', url: canonical, description: description || undefined, siteUrl: `${publicBase()}/` }),
        seo.jsonLd.breadcrumbs([{ name: 'OpenVibe.Live', url: `${publicBase()}/` }, { name: 'Docs', url: `${publicBase()}/docs` }, ...(name === 'README' ? [] : [{ name: title || name, url: canonical }])]),
    ].map(({ '@context': _context, ...node }) => node) };
    const jsonLdTag = `<script type="application/ld+json">${JSON.stringify(graph).replace(/</g, '\\u003c')}</script>`;
    const toc = headings.length
        ? `<nav class="toc" aria-label="On this page">${headings.map(h => `<a href="#${h.id}">${escapeHtml(h.text)}</a>`).join('')}</nav>`
        : '';
    return `<!DOCTYPE html>
<html lang="en">
<head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1.0">
    <title>${escapeHtml(pageTitle)}</title>
    ${brandFamily.head()}
    <script src="/shared/theme-loader.js"></script>
    <link rel="canonical" href="${escapeHtml(canonical)}">
    <link rel="alternate" type="application/rss+xml" title="OpenVibe.Live — new content" href="${escapeHtml(`${publicBase()}/feed.xml`)}">
    ${jsonLdTag}
    ${agentLayer.linkHeaderTags(pagePath(name)).head.replace(/\n/g, '\n    ')}${description ? `
    <meta name="description" content="${escapeHtml(description)}">
    <meta property="og:type" content="article">
    <meta property="og:site_name" content="OpenVibe.Live">
    <meta property="og:title" content="${escapeHtml(title || 'OpenVibe.Live Docs')}">
    <meta property="og:description" content="${escapeHtml(description)}">
    <meta property="og:url" content="${escapeHtml(canonical)}">
    <meta property="og:image" content="${escapeHtml(new URL(social.url('live') || '/og-image.png', canonical).href)}">
    <meta name="twitter:card" content="summary_large_image">` : ''}
    <style>
        /* The reader's theme (theme-loader.js, 2026-11-01): the docs were dark whatever the reader chose. */
        :root { --d-bg: var(--bg-primary, #0d0d0f); --d-bg-2: var(--bg-secondary, #16161a); --d-bg-3: var(--bg-tertiary, #1e1e24);
                --d-text: var(--text-primary, #e8e6e3); --d-text-2: var(--text-secondary, #9a9a9a); --d-muted: var(--text-muted, #7a7a84);
                --d-accent: var(--accent, #8b5cf6); --d-link: var(--accent-text, var(--accent-light, #a78bfa)); --d-border: var(--border, #2a2a32);
                color-scheme: var(--color-scheme, dark); }
        * { box-sizing: border-box; }
        html, body { margin: 0; background: var(--d-bg); color: var(--d-text); font: 15px/1.6 system-ui, -apple-system, "Segoe UI", Roboto, sans-serif; }
        a { color: var(--d-link); }
        .top { display: flex; align-items: center; gap: 14px; padding: 12px 20px; border-bottom: 1px solid var(--d-border); background: var(--d-bg-2); font-size: 0.9rem; }
        .top .brand { font-weight: 700; color: var(--d-text); text-decoration: none; display: flex; align-items: center; gap: 8px; }
        .top .brand::before { content: ''; width: 18px; height: 18px; border-radius: 5px; background: linear-gradient(135deg, var(--d-accent), color-mix(in srgb, var(--d-accent) 70%, #000)); }
        .top .sep { color: var(--d-muted); }
        .top .right { margin-left: auto; display: flex; gap: 14px; }
        main { max-width: 880px; margin: 0 auto; padding: 24px 20px 64px; }
        h1 { font-size: 1.9rem; margin: 0 0 12px; line-height: 1.25; }
        h2 { font-size: 1.35rem; margin: 2.2em 0 0.6em; padding-bottom: 6px; border-bottom: 1px solid var(--d-border); }
        h3 { font-size: 1.1rem; margin: 1.8em 0 0.5em; }
        h4 { font-size: 1rem; margin: 1.5em 0 0.4em; }
        h1, h2, h3, h4 { scroll-margin-top: 16px; }
        .anchor { margin-left: 8px; color: var(--d-muted); text-decoration: none; opacity: 0; font-weight: 400; }
        h1:hover .anchor, h2:hover .anchor, h3:hover .anchor, h4:hover .anchor, .anchor:focus { opacity: 1; }
        p, ul, ol, blockquote, pre, .table-wrap { margin: 0 0 1em; }
        li { margin: 0.25em 0; }
        /* A long command or URL in running text breaks anywhere rather than pushing the page sideways on a phone (11-14:
           /docs/whip was 504 px wide at 390, rundown 594); a code block keeps its lines and scrolls inside itself. */
        code { font: 0.9em ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; background: var(--d-bg-3); padding: 1px 5px; border-radius: 4px; overflow-wrap: anywhere; }
        pre { background: var(--d-bg-2); border: 1px solid var(--d-border); border-radius: 10px; padding: 14px 16px; overflow-x: auto; position: relative; }
        pre:focus-visible { outline: 2px solid var(--d-link); outline-offset: 2px; }
        pre code { background: none; padding: 0; font-size: 0.85rem; line-height: 1.5; overflow-wrap: normal; }
        pre[data-lang]::before { content: attr(data-lang); position: absolute; top: 6px; right: 12px; font-size: 0.7rem; color: var(--d-muted); text-transform: uppercase; letter-spacing: 0.06em; }
        blockquote { border-left: 3px solid var(--d-accent); background: color-mix(in srgb, var(--d-accent) 8%, transparent); padding: 10px 16px; border-radius: 0 8px 8px 0; }
        blockquote p:last-child { margin: 0; }
        .table-wrap { overflow-x: auto; }
        table { border-collapse: collapse; width: 100%; font-size: 0.92rem; }
        th, td { text-align: left; padding: 8px 10px; border: 1px solid var(--d-border); vertical-align: top; }
        th { background: var(--d-bg-2); }
        tr:nth-child(even) td { background: color-mix(in srgb, var(--d-text) 3%, transparent); }
        hr { border: 0; border-top: 1px solid var(--d-border); margin: 2em 0; }
        .toc { display: flex; flex-wrap: wrap; gap: 6px 14px; font-size: 0.85rem; margin: 0 0 24px; padding: 12px 14px; background: var(--d-bg-2); border: 1px solid var(--d-border); border-radius: 10px; }
        .toc a { color: var(--d-text-2); text-decoration: none; }
        .toc a:hover { color: var(--d-link); }
        .foot { margin-top: 48px; padding-top: 16px; border-top: 1px solid var(--d-border); font-size: 0.85rem; color: var(--d-text-2); }
    </style>
</head>
<body>
<header class="top">
    <a class="brand" href="/">OpenVibe.Live</a><span class="sep">/</span><a href="/docs">Docs</a>
    <div class="right"><a href="${GITHUB_BLOB}/docs/${escapeHtml(name)}.md" rel="noopener">Source on GitHub</a></div>
</header>
<main>
${toc}
${html}
<p class="foot">This page is rendered from <code>docs/${escapeHtml(name)}.md</code> in the <a href="https://github.com/OpenVibers/OpenVibe.Live" rel="noopener">OpenVibe.Live repository</a>. Found a mistake? Edit it there.</p>
</main>
</body>
</html>`;
}

// ── Routes ───────────────────────────────────────────────────

function loadDoc(name) {
    if (!/^[a-z0-9-]+$/i.test(name)) return null;
    const file = path.join(DOCS_DIR, `${name}.md`);
    if (!file.startsWith(DOCS_DIR + path.sep)) return null;
    try {
        return fs.readFileSync(file, 'utf8');
    } catch {
        return null;
    }
}

const pagePath = (name) => (name === 'README' ? '/docs' : `/docs/${name}`);

function sendDoc(req, res, name) {
    const markdown = loadDoc(name);
    if (markdown === null) return res.status(404).type('text/plain').send('No such doc');
    const rendered = renderMarkdown(markdown);
    res.set('Cache-Control', cache.htmlHeaders({ maxAge: 300 }));
    res.set('Link', agentLayer.linkHeaderTags(pagePath(name)).header);
    res.type('html').send(require('../web/theme-paint').apply(renderPage({ name, ...rendered }), true));
}

/** A relative link in a doc's Markdown as its twin serves it: another doc is that doc's twin (whip.md → /docs/whip.md). */
function twinHref(href) {
    if (AS_WRITTEN.test(href)) return href;
    const doc = href.match(LOCAL_DOC);
    return doc ? `${pagePath(doc[1])}.md${doc[2]}` : rewriteHref(href);
}

/** A doc's own Markdown with its relative links made absolute; links inside fenced code are text and stay. */
function twinMarkdown(markdown) {
    return String(markdown).split(/(^(?:```|~~~)[^\n]*\n[\s\S]*?^(?:```|~~~)[ \t]*$)/m)
        .map((part, i) => (i % 2 ? part : part.replace(/\]\(([^)\s]+)((?:\s+"[^"]*")?)\)/g, (m, href, title) => `](${twinHref(href)}${title})`)))
        .join('');
}

/**
 * The Markdown twin of a doc (AGT-5): the file as written, at /docs.md and /docs/<name>.md. Mounted in server/index.js
 * before the agent layer, which answers an .md it does not render with a 404.
 */
function sendTwin(req, res) {
    const name = req.params.name || 'README';
    const markdown = loadDoc(name);
    res.type('text/markdown; charset=utf-8');
    if (markdown === null) return res.status(404).send('# Not found\n');
    res.set('Cache-Control', cache.htmlHeaders({ maxAge: 300 }));
    res.set('Link', `<${publicBase()}${pagePath(name)}>; rel="canonical", </llms.txt>; rel="describedby"`);
    res.send(twinMarkdown(markdown));
}

router.get('/', (req, res) => sendDoc(req, res, 'README'));
router.get('/:name', (req, res) => sendDoc(req, res, req.params.name));

module.exports = router;
module.exports._renderMarkdown = renderMarkdown;
module.exports._rewriteHref = rewriteHref;
module.exports._slugify = slugify;
module.exports._renderPage = renderPage;
module.exports.sendTwin = sendTwin;
module.exports._twinMarkdown = twinMarkdown;
