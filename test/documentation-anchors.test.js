'use strict';
// The Help & docs page (/documentation, the navbar's "Help & docs") gives each section an address (plan card 39,
// SEARCH-04): its tab bar is links to #docs-<tab>, each names the one section it opens, and that address opens it.
// The page's Markdown twin carries every section the bar names, in the same order, and no link to an anchor it has
// not got. Links to /documentation#… from the rest of the site name real sections. How the page looks is checked
// elsewhere (documentation-a11y, the browser smoke); this file only checks where the anchors land.

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const http = require('http');
const vm = require('vm');
const { parseHTML } = require('linkedom');

const ROOT = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const FRAGMENT = read('public/fragments/documentation.html');
const text = (el) => el.textContent.replace(/\s+/g, ' ').trim();

// ── documentation-anchors::nav-names-each-section-once ──
const { document: doc } = parseHTML(`<!DOCTYPE html><html><body>${FRAGMENT}</body></html>`);
const links = [...doc.querySelectorAll('#docs-tab-bar a.docs-tab')];
const sections = [...doc.querySelectorAll('.doc-tab-content')];
assert.ok(sections.length >= 10, `the page has its sections (${sections.length})`);
assert.strictEqual(doc.getElementById('docs-tab-bar').localName, 'nav', 'the tab bar is a nav (the twin leaves it out)');
assert.deepStrictEqual(links.map(a => a.getAttribute('href')), sections.map(s => `#docs-${s.dataset.docTab}`),
    'one link per section, in the order the sections come');
for (const a of links) {
    const id = a.getAttribute('href').slice(1);
    const targets = doc.querySelectorAll(`[id="${id}"]`);
    assert.strictEqual(targets.length, 1, `${a.getAttribute('href')} names exactly one element`);
    assert.ok(targets[0].classList.contains('doc-tab-content'), `${a.getAttribute('href')} lands on a section`);
    assert.ok(text(a), `${a.getAttribute('href')} has a label`);
}
const shown = sections.filter(s => !/display:\s*none/.test(s.getAttribute('style') || ''));
const current = links.filter(a => a.getAttribute('aria-current') === 'true' && a.classList.contains('active'));
assert.strictEqual(shown.length, 1, 'one section shows first');
assert.deepStrictEqual(current.map(a => a.getAttribute('href')), [`#${shown[0].id}`], 'the current link is the section that shows');

// The SPA keeps every page's markup in one document, so a section id may be used nowhere else on the site.
const sectionIds = new Set(sections.map(s => s.id));
for (const rel of ['public/index.html', ...fs.readdirSync(path.join(ROOT, 'public/fragments')).map(f => `public/fragments/${f}`)]) {
    if (rel.endsWith('/documentation.html') || !rel.endsWith('.html')) continue;
    for (const m of read(rel).matchAll(/\sid="([^"]+)"/g)) assert.ok(!sectionIds.has(m[1]), `${rel} also has id="${m[1]}"`);
}
console.log(`✅ documentation-anchors::nav-names-each-section-once: ${links.length} links, ${sections.length} sections`);

// ── documentation-anchors::address-opens-its-section ──
// app-docs.js as the page runs it, with app.js's own isModifiedLinkClick.
function loadPage(hash) {
    const { window, document } = parseHTML(`<!DOCTYPE html><html><body>${FRAGMENT}</body></html>`);
    const replaced = [];
    const location = { pathname: '/documentation', search: '', hash };
    const appJs = read('public/js/app.js');
    const modified = /function isModifiedLinkClick\(event\) \{[\s\S]*?\n\}/.exec(appJs);
    assert.ok(modified, 'app.js has isModifiedLinkClick');
    const sandbox = {
        window, document, location, console,
        history: { state: null, replaceState: (state, title, url) => { replaced.push(url); location.hash = url.slice(url.indexOf('#')); } },
        requestAnimationFrame: () => 0,
    };
    vm.createContext(sandbox);
    vm.runInContext(modified[0], sandbox);
    vm.runInContext(read('public/js/app-docs.js'), sandbox, { filename: 'app-docs.js' });
    vm.runInContext('initDocsTabScroller()', sandbox);
    const showing = () => [...document.querySelectorAll('.doc-tab-content')].filter(s => !/display:\s*none/.test(s.getAttribute('style') || '')).map(s => s.dataset.docTab);
    const active = () => [...document.querySelectorAll('.docs-tab.active')].map(a => [a.getAttribute('href'), a.getAttribute('aria-current')]);
    const click = (href, mods = {}) => {
        const link = document.querySelector(`.docs-tab[href="${href}"]`);
        const ev = new window.Event('click', { bubbles: true, cancelable: true });
        Object.assign(ev, { button: 0, metaKey: false, ctrlKey: false, shiftKey: false, altKey: false }, mods);
        link.dispatchEvent(ev);
        return ev.defaultPrevented;
    };
    const run = (code) => vm.runInContext(code, sandbox);
    return { showing, active, click, replaced, run };
}
{
    // A shared link to a section opens that section, and its tab is the current one.
    const chat = loadPage('#docs-chat');
    assert.deepStrictEqual(chat.showing(), ['chat'], '#docs-chat opens the chat section');
    assert.deepStrictEqual(chat.active(), [['#docs-chat', 'true']], 'and marks its tab');

    // An address the page has no section for (a retired or mistyped one) changes nothing: Getting Started stays.
    for (const hash of ['#docs-nope', '#docs-', '#chat', '#docs-chat"]', '']) {
        const page = loadPage(hash);
        assert.deepStrictEqual(page.showing(), ['start'], `${JSON.stringify(hash)} keeps the first section`);
        assert.deepStrictEqual(page.active(), [['#docs-start', 'true']], `${JSON.stringify(hash)} keeps the first tab`);
    }

    // Asked for a section it has not got, the page keeps the one showing (it used to hide them all).
    const absent = loadPage('#docs-auth');
    absent.run("showDocTab('nope')");
    assert.deepStrictEqual([absent.showing(), absent.active()], [['auth'], [['#docs-auth', 'true']]], 'an absent section blanks nothing');

    // A tab opens its section in place and puts its address in the bar, without a new history entry.
    const page = loadPage('');
    assert.strictEqual(page.click('#docs-auth'), true, 'a plain click stays on the page');
    assert.deepStrictEqual(page.showing(), ['auth']);
    assert.deepStrictEqual(page.active(), [['#docs-auth', 'true']], 'one current tab');
    assert.deepStrictEqual(page.replaced, ['/documentation#docs-auth'], 'the address names the section');
    // Ctrl-click (a new tab) is the browser's: the section showing and the address stay.
    assert.strictEqual(page.click('#docs-money', { ctrlKey: true }), false, 'a modified click is left to the browser');
    assert.deepStrictEqual([page.showing(), page.replaced.length], [['auth'], 1]);
    console.log('✅ documentation-anchors::address-opens-its-section: a section address opens it, an unknown one changes nothing');
}

// ── documentation-anchors::markdown-twin-has-every-section ──
const githubSlug = (s) => s.toLowerCase().replace(/[^\p{L}\p{M}\p{N}\p{Pc} -]/gu, '').replace(/ /g, '-');
(async () => {
    const express = require('express');
    const { createAgentPages } = require('../server/agent-pages');
    const { renderPublicPage } = createAgentPages();
    const app = express();
    require('openvibe-shared/agent-layer').mount(app, { descriptor: require('../server/agent-descriptor'), render: renderPublicPage });
    const server = await new Promise((ok) => { const s = http.createServer(app).listen(0, '127.0.0.1', () => ok(s)); });
    let twin;
    try {
        const res = await fetch(`http://127.0.0.1:${server.address().port}/documentation.md`);
        assert.strictEqual(res.status, 200, '/documentation has a Markdown twin');
        twin = await res.text();
    } finally {
        server.close();
    }
    const prose = twin.replace(/^(~{3,}|`{3,})[^\n]*\n[\s\S]*?^\1[ \t]*$/gm, '');
    const headings = [...prose.matchAll(/^(#{1,6}) +(.+?)\s*$/gm)].map(m => ({ level: m[1].length, label: m[2] }));
    // Each section's heading, in the twin, in the order the tab bar names them.
    const wanted = sections.map(s => `## ${text(s.querySelector('h2'))}`);
    const twinH2 = headings.filter(h => h.level === 2).map(h => `## ${h.label.replace(/\\(.)/g, '$1').replace(/\s+/g, ' ').trim()}`);
    let at = -1;
    for (const w of wanted) {
        const i = twinH2.indexOf(w, at + 1);
        assert.ok(i > at, `the twin has "${w}" after the section before it`);
        at = i;
    }
    // The tab bar is not in the twin, and every same-page anchor the twin has names one of its headings.
    assert.ok(!/\(#docs-/.test(prose), 'the twin carries no tab-bar link');
    const slugs = new Set();
    for (const h of headings) {
        const base = githubSlug(h.label.replace(/\[([^\]]*)\]\([^)]*\)/g, '$1').replace(/[`*]/g, ''));
        let id = base;
        for (let n = 1; slugs.has(id); n++) id = `${base}-${n}`;
        slugs.add(id);
    }
    const dead = [...prose.matchAll(/\]\(#([^)\s]+)\)/g)].map(m => m[1]).filter(a => !slugs.has(decodeURIComponent(a)));
    assert.deepStrictEqual(dead, [], 'the twin links only to its own headings');
    console.log(`✅ documentation-anchors::markdown-twin-has-every-section: ${wanted.length} sections in the twin, in order`);

    // ── documentation-anchors::site-links-name-real-sections ──
    // A pattern written in a comment (#docs-<tab>, #docs-${tab}) is not a link.
    const LINK = /(?:https?:\/\/openvibe\.live)?\/documentation\/?(?:\?[^#\s"'`<>)]*)?#([\w-]+)(?![\w<{$-])/g;
    assert.deepStrictEqual(['href="/documentation#docs-chat"', '(https://openvibe.live/documentation/?x=1#docs-ai)', '/api/documentation#x', '/documentation',
        '/documentation#docs-<tab>', '`/documentation#docs-${tab}`']
        .flatMap(s => [...s.matchAll(LINK)].filter(m => !/\w$/.test(s.slice(0, m.index))).map(m => m[1])), ['docs-chat', 'docs-ai'], 'the scan finds links to sections');
    function* files(dir) {
        for (const e of fs.readdirSync(path.join(ROOT, dir), { withFileTypes: true })) {
            const rel = `${dir}/${e.name}`;
            if (e.isDirectory()) { if (!['node_modules', 'vendor'].includes(e.name)) yield* files(rel); }
            else if (/\.(?:html|js|json|txt|md)$/.test(e.name)) yield rel;
        }
    }
    const bad = [];
    let found = 0;
    for (const rel of [...files('public'), ...files('server'), ...files('scripts'), ...files('docs'), 'README.md', 'AGENTS.md', 'SETUP.md']) {
        const src = read(rel);
        for (const m of src.matchAll(LINK)) {
            if (/\w$/.test(src.slice(0, m.index))) continue;   // /api/documentation#… is not the page
            found++;
            if (!sectionIds.has(decodeURIComponent(m[1]))) bad.push(`${rel}: ${m[0]}`);
        }
    }
    assert.deepStrictEqual(bad, [], 'links to /documentation#… that name no section');
    console.log(`✅ documentation-anchors::site-links-name-real-sections: links from the site to a section, each to a real one (${found})`);
})().catch((e) => { console.error(e); process.exit(1); });
