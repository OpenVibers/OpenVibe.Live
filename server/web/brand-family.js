'use strict';
/**
 * Live's favicon, touch icon, manifest and share card as members of the one OpenVibe brand family (plan 149; Network's
 * twin is OpenVibe.Network server/brand-family.js).
 *
 * Each one is the file openvibe-shared ships at Live's pin, at an address that carries its content revision, so no CDN
 * or browser keeps an old mark. Live used to keep its own copies (public/assets/logo*.svg|png, public/manifest.webmanifest)
 * at addresses with no revision; they had drifted from the mark Shared draws for Live.
 *
 *   files()          { favicon, touch, manifest, card }: the addresses the pages name
 *   head()           the three head tags for them
 *   apply(html)      a page's <!--ov:brand--> marker becomes head(), and a bare share card URL gets its revision
 *                    (server/web/assets.js rewriteHtml runs it on every document: the shell, SEO pages, docs)
 *   complete(html)   a page Live does not write (the shared Terms, Privacy and DMCA, server/web/legal-pages.js) gets
 *                    whichever of the three head tags it lacks, so it names the same touch icon and manifest
 *   register(app)    /shared/icons/* and /shared/manifest/* answer from Shared, and the old addresses
 *                    (/manifest.webmanifest, /assets/logo-192.png…) answer Shared's current bytes, short cache, for
 *                    installed apps, the ban page and the sites that still link them
 *   check(family)    compares Live's pin with a /brand/family.json from OpenVibe.Design (scripts/brand-family-check.js)
 *   localCopies()    old copies back in public/ that would shadow the legacy routes
 */
const fs = require('fs');
const path = require('path');
const appIcon = require('openvibe-shared/app-icon');
const appIcons = require('openvibe-shared/app-icons');
const serve = require('openvibe-shared/serve');
const social = require('openvibe-shared/social');

const SITE = 'live';
const ORIGIN = 'https://openvibe.live';
const FAMILY_URL = 'https://openvibe.design/brand/family.json';
const MARK = '<!--ov:brand-->';
const BARE_CARD = `"${ORIGIN}/shared/social/${SITE}.jpg"`;
const SHARED_ROUTE = /^\/(?:icons\/[a-z0-9-]+\.png|manifest\/[a-z0-9-]+\.webmanifest)$/;

const revOf = (url) => (url ? new URL(url, ORIGIN).searchParams.get('v') : null);
const sharedName = (url) => new URL(url, ORIGIN).pathname.replace(/^\/shared/, '');

function files() {
    return {
        favicon: appIcon.faviconUrl(SITE),
        touch: appIcons.url(SITE, 192),
        manifest: serve.manifestUrl(SITE),
        card: social.url(SITE, `${ORIGIN}/shared`),
    };
}

function head() {
    const f = files();
    return [
        `<link rel="icon" type="image/svg+xml" data-ov-icon="${SITE}" href="${f.favicon}">`,
        `<link rel="apple-touch-icon" href="${f.touch}">`,
        `<link rel="manifest" href="${f.manifest}">`,
    ].join('\n    ');
}

function apply(html) {
    if (typeof html !== 'string') return html;
    if (html.includes(MARK)) html = html.replace(MARK, head);
    if (html.includes(BARE_CARD)) html = html.split(BARE_CARD).join(`"${files().card}"`);
    return html;
}

/**
 * A page from openvibe-shared (the legal pages since 12-24) names Shared's favicon itself but no touch icon and no
 * manifest. Add whichever of the three tags its head lacks, before </head>; a tag it has is left as it is.
 */
function complete(html) {
    if (typeof html !== 'string') return html;
    const end = html.indexOf('</head>');
    if (end < 0) return html;
    const top = html.slice(0, end);
    const [favicon, touch, manifest] = head().split('\n    ');
    const add = [];
    if (!/<link\b[^>]*\brel="(?:shortcut )?icon"/.test(top)) add.push(favicon);
    if (!/<link\b[^>]*\brel="apple-touch-icon"/.test(top)) add.push(touch);
    if (!/<link\b[^>]*\brel="manifest"/.test(top)) add.push(manifest);
    return add.length ? `${top}${add.join('\n')}\n${html.slice(end)}` : html;
}

// Shared ships no 72 px icon: the old badge address answers the 192 px one. /assets/logo.svg is the mark on its tile.
const LEGACY = {
    '/manifest.webmanifest': sharedName(serve.manifestUrl(SITE)),
    '/assets/logo.svg': sharedName(appIcon.faviconUrl(SITE)),
    '/assets/logo-72.png': sharedName(appIcons.url(SITE, 192)),
    '/assets/logo-192.png': sharedName(appIcons.url(SITE, 192)),
    '/assets/logo-512.png': sharedName(appIcons.url(SITE, 512)),
    '/assets/logo-maskable-192.png': sharedName(appIcons.url(SITE, 192, { maskable: true })),
    '/assets/logo-maskable-512.png': sharedName(appIcons.url(SITE, 512, { maskable: true })),
};

/** Before Live's own /shared file list (which knows files by name only) and before express.static. */
function register(app) {
    const handler = serve.handler();
    const missing = (res) => res.status(404).type('text/plain').send('Not found');
    app.use('/shared', (req, res, next) => (SHARED_ROUTE.test(req.path) ? handler(req, res, () => missing(res)) : next()));
    // The exact old address only: an Express route would also take /ASSETS/LOGO.SVG and /assets/logo.svg/ (routes
    // ignore case and a trailing slash), find no entry, and leave req.url undefined, which throws in the response's
    // finish listeners and stops the process.
    const legacy = new Map(Object.entries(LEGACY));
    app.use((req, res, next) => {
        if (req.method !== 'GET' && req.method !== 'HEAD') return next();
        const target = legacy.get(req.path);
        if (!target) return next();
        req.url = target;
        handler(req, res, () => missing(res));
    });
}

/** The family's files Live serves from the same openvibe-shared release, by the family's names. */
function ours() {
    return {
        'openvibe-app-icon-512.png': appIcons.url('network', 512),
        'ov-brand.woff2': serve.url('ov-brand.woff2'),
    };
}

function pinned() {
    try { return require('openvibe-shared/package.json').version; } catch { return null; }
}

function check(family) {
    if (!family || family.family !== 'openvibe-brand' || !Array.isArray(family.files)) throw new Error('not an OpenVibe brand family (family.json)');
    const listed = new Map(family.files.map((f) => [f.name, f]));
    const checked = Object.entries(ours()).map(([name, url]) => {
        const entry = listed.get(name);
        const rev = revOf(url);
        return { name, ours: rev, listed: entry ? entry.rev : null, ok: Boolean(entry) && Boolean(rev) && entry.rev === rev };
    });
    const shared = { ours: pinned(), listed: family.shared || null };
    shared.ok = Boolean(shared.ours) && shared.ours === shared.listed;
    const own = Object.entries(files()).map(([name, url]) => ({ name, ok: Boolean(revOf(url)) }));
    return { version: family.version, shared, ok: shared.ok && checked.every((c) => c.ok) && own.every((o) => o.ok), checked, own };
}

function localCopies(publicDir = path.join(__dirname, '..', '..', 'public')) {
    return Object.keys(LEGACY).filter((p) => fs.existsSync(path.join(publicDir, p)));
}

module.exports = { MARK, FAMILY_URL, LEGACY, SHARED_ROUTE, files, head, apply, complete, register, ours, check, localCopies };
