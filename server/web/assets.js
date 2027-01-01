'use strict';
/**
 * Content-addressed asset URLs, computed at runtime — no build step, no hand-maintained ?v=N.
 *
 * Every HTML document the server sends has its /js, /css, /shared and /fragments references
 * rewritten to `?v=<first 12 hex of sha256(file)>`. A changed file gets a new URL; an unchanged
 * file keeps its URL (and its warm browser/CDN cache) across deploys.
 *
 * Why a hash and not the old counters: the counters were edited by hand in six HTML files and
 * drifted. popout-chat.html still asked for app.js?v=132 when index.html was on 184, and because a
 * ?v= URL is cached for a year as immutable, a popout could run months-old code.
 *
 * A request is only cached as immutable when its ?v= matches the bytes being served. A mismatch
 * is one of two things:
 *   - a page rendered before a deploy asking for the previous version. When releases live side by
 *     side (/opt/openvibe.live/releases/<id>/public), the old bytes are still on disk and are served
 *     from there, so old HTML never runs new JS. That is what makes a deploy atomic for a browser.
 *   - anything else (a hand-typed URL, a legacy ?v=N). The current file is served with no-cache so
 *     no cache anywhere can pin the wrong bytes under that URL.
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const cache = require('openvibe-shared/cache-policy');
const { transform } = require('esbuild');

// Where static files are read from on every request. By default the public/ next to this file. In the
// release layout (deploy/scripts/deploy.sh) the unit sets OV_APP_ROOT=/opt/openvibe.live/current: the
// path goes through the `current` symlink, so a static-only release switch is served by the running
// process without a restart. OV_PUBLIC_DIR overrides it directly (tests).
const PUBLIC_DIR = path.resolve(process.env.OV_PUBLIC_DIR
    || (process.env.OV_APP_ROOT ? path.join(process.env.OV_APP_ROOT, 'public') : path.join(__dirname, '../../public')));
const RECHECK_MS = 2000;
const HASH_LEN = 12;
// Directories whose files are versioned in documents and loadable through the manifest.
const MANIFEST_DIRS = ['js', 'css', 'fragments'];
// Files only a page of its own asks for, in its own markup (hashed there): the app's pages need not carry their hashes.
const OWN_PAGE_ONLY = new Set(['/js/popout-guests.js', '/css/popout-guests.css']);
/** Shared files public/js loads with ov.url() (test/shared-urls-versioned.test.js keeps this list and the code in step). */
const SHARED_LOADED = ['/shared/ov-home.js', '/shared/ov-window.js', '/shared/notification-ui.js', '/shared/ov-icons.js',
    '/shared/history.js', '/shared/sso-client.js', '/shared/shipped.js', '/shared/ov-linkcard.js', '/shared/ov-picker.js', '/shared/ov-timeline.js', '/shared/player-prefs.js', '/shared/ov-terms.js',
    '/shared/ov-chat-embed.js', '/shared/ov-arrange.js',
    // A channel's paste cards open the shared rich preview (public/js/app-channel.js _channelPasteTips).
    '/shared/ov-preview.js', '/shared/ov-preview.css',
    // chat.js loads the items renderer itself when a decor update arrives before it has been loaded.
    '/shared/items.js'];
// The first-paint subset of style.css (server/web/critical-css.js): generated, not a file in public/.
const homeAppRow = require('./home-app-row');
const critical = require('./critical-css');
const drill = require('../drill');
const glyphHtml = require('./glyphs-html');
const brandFamily = require('./brand-family');
const siteFooter = require('./site-footer');
const CORE_CSS = '/css/style.core.css';
const REF_RE = /(["'])(\/(?:js|css|shared|fragments)\/[A-Za-z0-9_./-]+?\.(?:js|css|html))(?:\?v=[A-Za-z0-9_.-]*)?\1/g;
const MANIFEST_MARK = '<!--ov:asset-manifest-->';
// The look before first paint (openvibe-shared look-boot, plan L42): this browser's last painted look on this site, or
// the one a link from another OpenVibe page carried, with the display settings (the season switch among them).
const LOOK_BOOT_MARK = '<!--ov:look-boot-->';
const { BOOT: LOOK_BOOT } = require('openvibe-shared/look-boot');
const themePaint = require('./theme-paint');
const ROUTE_CSS_MARK = '<!--ov:route-css-->';
const ROUTE_JS_MARK = '<!--ov:route-js-->';
const FEATURES_PATH = path.join(PUBLIC_DIR, 'features.json');

let sharedDir = null;
let generation = 0;                 // bumps whenever any tracked file's hash changes
const files = new Map();            // urlPath -> { file, mtimeMs, size, hash, checkedAt }
const history = new Map();          // `${root}\0${urlPath}` -> [hashes] (releases are immutable)
// What a visitor downloads (2026-12-23): every script and stylesheet goes out without comments, indentation and long local
// names, at serve time, as openvibe-shared's own server does (no build step). The home page's files: 427 -> 252 KB brotli.
// Not the pinned libraries (/js/vendor, *.min.js), which are their releases' own bytes.
const SMALL_RE = /^\/(?:js|css|shared)\/(?!vendor\/).+\.(?:js|css)$/;
// A restore drill starts no programs (server/drill.js), so it serves the files themselves, under their own hashes.
const servedSmall = (urlPath) => !drill.enabled && SMALL_RE.test(urlPath) && !/\.min\.(?:js|css)$/.test(urlPath);
// Part of the hash of /js and /css files, so a change in HOW they are made small is a new address (the edge keeps an address
// for a year). Shared's files keep their plain content hash: Shared's own loaders name them by it (scripts/sibling-revs.json).
const SMALL_FORM = 'small-1';
const TOOL_PAUSE_MS = 60_000;       // the tool would not start: files go out as they are, and it is tried again after this
let toolBackAt = 0;
const smallBodies = new Map();      // `${file}:${mtime}:${size}` -> { hash, asIs, made: Promise<Buffer> }

/** The hash in a file's URL: its bytes, and for /js and /css the form they are served in. No minifying here: a page names ~200 files. */
function hashBytes(raw, urlPath) {
    return servedSmall(urlPath) && !urlPath.startsWith('/shared/') ? sha(Buffer.concat([raw, Buffer.from(`\n${SMALL_FORM}`)])) : sha(raw);
}

/**
 * The bytes to send for a file: made small once per file version, by esbuild's own process (async, so a stream's sockets
 * never wait for a 250 KB stylesheet). A file it cannot read goes out as it is. `hash` is of the very bytes that were read.
 */
function servedBytes(file, urlPath) {
    const st = fs.statSync(file);
    const key = `${fs.realpathSync(file)}:${st.mtimeMs}:${st.size}`;
    const hit = smallBodies.get(key);
    if (hit) return hit;
    const raw = fs.readFileSync(file);
    // async: a refusal to start the tool (server/drill.js) is thrown at once, and has to end as the file itself too.
    const small = async () => {
        if (Date.now() < toolBackAt) return null;
        const { code } = await transform(raw.toString('utf8'), { loader: urlPath.endsWith('.css') ? 'css' : 'js', minify: true, target: 'es2020', legalComments: 'inline', logLevel: 'silent' });
        return Buffer.from(code);
    };
    const entry = { hash: hashBytes(raw, urlPath), asIs: false };   // asIs: the tool was down, so not the bytes to keep for a year
    entry.made = small().then((body) => {
        if (!body) { entry.asIs = true; smallBodies.delete(key); }
        return body && body.length < raw.length ? body : raw;
    }, (err) => {
        const file = err && Array.isArray(err.errors);          // the file, not the tool: it will not read better next time
        if (!file) { entry.asIs = true; smallBodies.delete(key); toolBackAt = Date.now() + TOOL_PAUSE_MS; }
        console.warn(`[Assets] ${file ? urlPath : 'scripts and stylesheets'} ${file ? 'goes' : 'go'} out as ${file ? 'it is' : 'they are'}: ${String(err && err.message || err).split('\n')[0].slice(0, 200)}`);
        return raw;
    });
    smallBodies.set(key, entry);
    if (smallBodies.size > 600) smallBodies.delete(smallBodies.keys().next().value);
    return entry;
}

/**
 * Send a file's small form. `v` is the hash the address promises, when the answer may be kept for a year: a release that
 * switched between the check and this read has other bytes, and those must never be kept under that address.
 */
async function sendSmall(res, next, file, urlPath, v = null) {
    let body;
    try {
        const entry = servedBytes(file, urlPath);
        body = await entry.made;
        if (entry.asIs || (v && entry.hash !== v)) setNoCache(res);
    } catch (err) { setNoCache(res); return next(err); }   // listed but unreadable: this server's fault, never kept
    if (!res.get('Content-Type')) res.type(urlPath.endsWith('.css') ? 'css' : 'js');
    return res.send(body);
}

function setSharedDir(dir) { sharedDir = dir || null; }

function sha(buf) { return crypto.createHash('sha256').update(buf).digest('hex').slice(0, HASH_LEN); }

/** Absolute path for a URL path under `root`, or null if it escapes the root. */
function resolveIn(root, urlPath) {
    if (urlPath.startsWith('/shared/')) {
        return root === PUBLIC_DIR && sharedDir ? path.join(sharedDir, path.basename(urlPath)) : null;
    }
    const file = path.resolve(root, '.' + urlPath);
    return file.startsWith(root + path.sep) ? file : null;
}

/**
 * Current content hash of a public URL path, or null when there is no such file.
 * `fresh` skips the 2s recheck window: the immutable decision for a request must be made against the
 * bytes on disk right now, or a request in the moments after a release switch could be told the new
 * bytes belong to the old hash — and Cloudflare would cache that for a year.
 */
function hashOf(urlPath, { fresh = false } = {}) {
    if (critical.SUBSETS[urlPath]) { const c = critical.subset(urlPath); return c ? c.hash : null; }
    const now = Date.now();
    const entry = files.get(urlPath);
    if (entry && !fresh && now - entry.checkedAt < RECHECK_MS) return entry.hash;
    const file = resolveIn(PUBLIC_DIR, urlPath);
    let st = null;
    try { st = file && fs.statSync(file); } catch { st = null; }
    if (!st || !st.isFile()) {
        if (entry) { files.delete(urlPath); generation++; }
        return null;
    }
    if (entry && entry.mtimeMs === st.mtimeMs && entry.size === st.size) {
        entry.checkedAt = now;
        return entry.hash;
    }
    let hash;
    try { hash = hashBytes(fs.readFileSync(file), urlPath); } catch { return entry ? entry.hash : null; }
    if (!entry || entry.hash !== hash) generation++;
    files.set(urlPath, { file, mtimeMs: st.mtimeMs, size: st.size, hash, checkedAt: now });
    return hash;
}

function versioned(urlPath) {
    const h = hashOf(urlPath);
    return h ? `${urlPath}?v=${h}` : urlPath;
}

/**
 * Earlier releases, newest first, when running from a release directory
 * (<base>/releases/<id>/public). Empty for a plain checkout.
 */
let _historyRoots = null, _historyAt = 0;
function historyRoots() {
    const now = Date.now();
    let real;
    try { real = fs.realpathSync(PUBLIC_DIR); } catch { return []; }
    // Recomputed whenever `current` points somewhere new, so the release that was live a moment ago is
    // immediately one of the previous releases.
    if (_historyRoots && _historyRoots.real === real && now - _historyAt < 30000) return _historyRoots;
    _historyAt = now;
    _historyRoots = [];
    _historyRoots.real = real;
    try {
        const releaseDir = path.dirname(real);
        const releasesDir = path.dirname(releaseDir);
        if (path.basename(real) !== 'public' || path.basename(releasesDir) !== 'releases') return _historyRoots;
        _historyRoots = fs.readdirSync(releasesDir)
            .map((name) => path.join(releasesDir, name))
            .filter((dir) => dir !== releaseDir)
            .map((dir) => { try { return { dir, mtime: fs.statSync(dir).mtimeMs }; } catch { return null; } })
            .filter(Boolean)
            .sort((a, b) => b.mtime - a.mtime)
            .slice(0, 4)
            .map((r) => path.join(r.dir, 'public'));
        _historyRoots.real = real;
    } catch { /* not a release layout */ }
    return _historyRoots;
}

/** The file for `urlPath` whose content hash is `hash` in an earlier release, if one is still on disk. */
function findPrevious(urlPath, hash) {
    if (urlPath.startsWith('/shared/')) return null;
    for (const root of historyRoots()) {
        const file = resolveIn(root, urlPath);
        if (!file) continue;
        const key = `${root}\0${urlPath}`;
        let h = history.get(key);
        if (h === undefined) {
            // The plain hash too: a page open since before files were served small names them by it.
            try { const raw = fs.readFileSync(file); h = [hashBytes(raw, urlPath), sha(raw)]; } catch { h = []; }
            history.set(key, h);
            if (history.size > 4000) history.delete(history.keys().next().value);
        }
        if (h.includes(hash)) return file;
    }
    return null;
}

/** { "/js/app.js": "abc123…", … } for every loadable file. Rebuilt at most every RECHECK_MS. */
let _manifest = null, _manifestAt = 0;
function manifest() {
    const now = Date.now();
    if (_manifest && now - _manifestAt < RECHECK_MS) return _manifest;
    const out = {};
    for (const dir of MANIFEST_DIRS) {
        const walk = (rel) => {
            let entries = [];
            try { entries = fs.readdirSync(path.join(PUBLIC_DIR, rel), { withFileTypes: true }); } catch { return; }
            for (const e of entries) {
                const childRel = `${rel}/${e.name}`;
                if (e.isDirectory()) walk(childRel);
                else if (/\.(js|css|html)$/.test(e.name)) {
                    const urlPath = '/' + childRel;
                    const h = OWN_PAGE_ONLY.has(urlPath) ? null : hashOf(urlPath);
                    if (h) out[urlPath] = h;
                }
            }
        };
        walk(dir);
    }
    // The Shared files this site's own scripts load by themselves (not through the navbar, which carries its own
    // revisions): ov.url() gives them their content hash. Bare, Cloudflare and the browser kept a release's old copy
    // for up to ten minutes and ran it beside the new search.js (12-12: the home's feed glimpse loaded ov-home.js
    // first, so the menu Feed drew 4.406.0's card head after 4.408.0 was live).
    for (const urlPath of SHARED_LOADED) {
        const h = hashOf(urlPath);
        if (h) out[urlPath] = h;
    }
    // The Shared files a feature names (features.json): the runtime loads them by these hashes too (12-15: chatUI's
    // /shared/ov-composer.js was fetched bare when a channel page started chat, so the copy it had prefetched by its hash
    // went unused, and a navigation to any route with a Shared script fetched it bare as well).
    for (const f of Object.values(features().features || {})) {
        for (const urlPath of [...(f.js || []), ...(f.css || [])]) {
            if (!urlPath.startsWith('/shared/') || out[urlPath]) continue;
            const h = hashOf(urlPath);
            if (h) out[urlPath] = h;
        }
    }
    _manifest = out;
    _manifestAt = now;
    return out;
}

/**
 * One id for the client as a whole: the hash of every hash in the manifest, so it changes when any page script,
 * stylesheet or fragment does. The shell carries the one it was rendered with (the ov-assets block) and
 * GET /api/client-release answers the current one: a tab left open across a deploy compares the two (public/js/app.js).
 */
function clientRelease() {
    const m = manifest();
    return sha(Object.keys(m).sort().map((k) => `${k} ${m[k]}`).join('\n'));
}

/** public/features.json — the feature/route registry shared with public/js/ov-loader.js. */
let _features = null, _featuresMtime = 0, _featuresAt = 0;
function features() {
    const now = Date.now();
    if (_features && now - _featuresAt < RECHECK_MS) return _features;
    _featuresAt = now;
    try {
        const st = fs.statSync(FEATURES_PATH);
        if (!_features || st.mtimeMs !== _featuresMtime) {
            const parsed = JSON.parse(fs.readFileSync(FEATURES_PATH, 'utf8'));
            _features = {
                features: parsed.features || {},
                routes: (parsed.routes || []).map((r) => ({ ...r, re: new RegExp(r.path) })),
            };
            _featuresMtime = st.mtimeMs;
            generation++;
        }
    } catch (e) {
        if (!_features) _features = { features: {}, routes: [] };
    }
    return _features;
}

/** Stylesheets that belong right after style.css in the cascade (see public/js/ov-loader.js). */
function isEarlyCss(href) {
    return href.startsWith('/css/features/') || href === '/css/home-fx.css' || href === '/css/home-tour.css';
}

/** Feature names for a URL path, dependencies first, each once. */
function featuresFor(urlPath) {
    const reg = features();
    const out = [];
    const visit = (name) => {
        if (out.includes(name) || !reg.features[name]) return;
        for (const dep of reg.features[name].deps || []) visit(dep);
        out.push(name);
    };
    for (const r of reg.routes) if (r.re.test(urlPath || '/')) r.features.forEach(visit);
    return out;
}

/** The CSS and JS a route needs at first paint, in load order, without duplicates; `deferred` are the stylesheets a
 * feature names in `deferCss` (styles for content its script draws later, below the fold), which are linked without
 * blocking the first paint (2026-11-19: the home tour's 10 KB held up the home page's first paint on slow lines). */
function routeAssets(urlPath) {
    const reg = features();
    const css = [], js = [], deferred = new Set();
    for (const name of featuresFor(urlPath)) {
        const f = reg.features[name];
        for (const c of f.css || []) if (!css.includes(c)) css.push(c);
        for (const j of f.js || []) if (!js.includes(j)) js.push(j);
        for (const c of f.deferCss || []) deferred.add(c);
    }
    return { features: featuresFor(urlPath), css, js, deferred };
}

/**
 * Scripts a route fetches early and runs on first use: the features its `soon` names (12-15: a channel page names
 * chatUI, 673 KB of chat that ran before the channel could draw; it is fetched now, at low priority, and runs when the
 * channel first starts chat, through the feature's stubs). Scripts the route already runs are left out.
 */
function soonScripts(urlPath, have = []) { return soonAssets(urlPath, 'js', have); }

/**
 * Stylesheets those features need that the route does not link (Ask 23, 12-23: chatUI's /shared/ov-composer.css, the
 * box's look). They are prefetched too, not linked: the runtime links each when the feature starts and runs its scripts
 * once they have loaded (or failed, or timed out), so the box is styled when it mounts and the cache has the file.
 */
function soonStyles(urlPath, have = []) { return soonAssets(urlPath, 'css', have); }

function soonAssets(urlPath, kind, have) {
    const reg = features();
    const out = [];
    for (const r of reg.routes) {
        if (!r.re.test(urlPath || '/')) continue;
        for (const name of r.soon || []) for (const j of (reg.features[name] && reg.features[name][kind]) || []) if (!have.includes(j) && !out.includes(j)) out.push(j);
    }
    return out;
}

/** Rewrite asset references in an HTML string and fill the manifest placeholder, if present. */
function rewriteHtml(html, themed = true) {
    let out = html.replace(REF_RE, (m, q, urlPath) => {
        const h = hashOf(urlPath);
        return h ? `${q}${urlPath}?v=${h}${q}` : m;
    });
    // The tab icon, touch icon, manifest and share card: Shared's files at their revisions (plan 149, brand-family.js).
    out = brandFamily.apply(out);
    // The network's icons, drawn here rather than swapped in the browser (plan L49; server/web/glyphs-html.js).
    out = glyphHtml.render(out);
    if (out.includes('</head>') && /\bovg" data-ovg=/.test(out) && !out.includes('id="ov-glyphs-first"')) out = out.replace('</head>', () => `<style id="ov-glyphs-first">${glyphHtml.STYLE}</style>\n</head>`);
    const hasLookBoot = out.includes(LOOK_BOOT_MARK);
    if (hasLookBoot) out = out.replace(LOOK_BOOT_MARK, () => themePaint.urls() ? '' : `<script>${LOOK_BOOT}</script>`);
    if (themed) out = themePaint.apply(out, hasLookBoot);
    if (out.includes(MANIFEST_MARK)) {
        const reg = features();
        const payload = {
            v: manifest(),
            release: clientRelease(),
            features: reg.features,
            routes: reg.routes.map(({ path: p, features: f }) => ({ path: p, features: f })),
        };
        const json = JSON.stringify(payload).replace(/</g, '\\u003c');
        out = out.replace(MANIFEST_MARK, `<script type="application/json" id="ov-assets">${json}</script>`);
    }
    return out;
}

/**
 * The SPA shell for a specific URL: the route's stylesheets go in the head (so the first paint is
 * styled) and its scripts after the core scripts (so they have run before the router does). Every
 * other route's code stays out of the document until someone navigates there.
 */
// The server puts this small, self-contained fit in the home's head, to run in the first frame, before the first paint. The later
// app-home.js fit uses the same sizes, ruler styles and line-height test, and can still remeasure on font/width
// or copy changes. Put every candidate in one ruler before reading, so there is no layout per size.
function firstFit() {
    const authored = document.getElementById('hero-tagline-static'), generated = document.getElementById('hero-tagline-generated');
    if (!authored || !generated) return;
    const place = authored.parentElement, line = generated.hidden ? authored : generated;
    const ruler = place.appendChild(Object.assign(document.createElement('div'), { className: 'hero-tagline hero-ruler', inert: true }));
    try {
        const sizes = Array.from({ length: 16 }, (_, k) => {
            const copy = ruler.appendChild(line.cloneNode(true));
            for (const n of [copy, ...copy.querySelectorAll('[id]')]) n.removeAttribute('id');
            copy.removeAttribute('hidden'); copy.removeAttribute('style'); copy.classList.remove('is-standby');
            copy.style.fontSize = `max(1.05rem, 1em - ${2 * k}px)`;
            return copy;
        });
        if (!place.clientWidth) return;
        const floor = parseFloat(getComputedStyle(document.documentElement).fontSize) * 1.05 + .01;
        let k = 0, size, style;
        while ((size = parseFloat((style = getComputedStyle(sizes[k])).fontSize)) > floor && sizes[k].offsetHeight > 2.5 * parseFloat(style.lineHeight) && k < 15) k++;
        line.style.fontSize = k ? size + 'px' : '';
    } finally { ruler.remove(); }
}


function renderRoute(html, urlPath) {
    if (!html.includes(ROUTE_CSS_MARK) && !html.includes(ROUTE_JS_MARK)) return html;
    const { features: names, css, js, deferred } = routeAssets(urlPath);
    // A deferred stylesheet keeps its place in the cascade and arrives without blocking (media="print" until loaded).
    // A stylesheet with a first-paint subset measured on this route (critical-css.js: home.css on "/") links the subset
    // as the blocking file and itself right after it, without blocking: once it has arrived the cascade is the same.
    const later = (c) => `<link rel="stylesheet" href="${versioned(c)}" media="print" onload="this.media='all';this.onload=null" data-ov-feature-asset>`;
    const tag = (c) => {
        if (deferred.has(c)) return later(c);
        const sub = critical.subsetFor(c, urlPath);
        const h = sub && hashOf(sub);
        if (h) return `<link rel="stylesheet" href="${sub}?v=${h}" data-ov-first-paint>\n    ${later(c)}\n    <noscript><link rel="stylesheet" href="${versioned(c)}"></noscript>`;
        return `<link rel="stylesheet" href="${versioned(c)}" data-ov-feature-asset>`;
    };
    // Split-out rules keep their cascade position (right after style.css); stylesheets that were always
    // separate files keep theirs (after every global stylesheet). js/ov-loader.js applies the same rule.
    const cssTags = css.filter(isEarlyCss).map(tag).join('\n    ');
    const lateTags = css.filter((c) => !isEarlyCss(c)).map(tag).join('\n    ');
    const jsTags = js.map((j) => `<script src="${versioned(j)}" defer data-ov-feature-asset></script>`)
        .concat(soonScripts(urlPath, js).map((j) => `<link rel="prefetch" as="script" href="${versioned(j)}" data-ov-soon>`))
        .concat(soonStyles(urlPath, css).map((c) => `<link rel="prefetch" as="style" href="${versioned(c)}" data-ov-soon>`)).join('\n');
    const bootTag = `<script type="application/json" id="ov-route-features">${JSON.stringify(names)}</script>`;
    let out = html.replace(ROUTE_CSS_MARK, cssTags).replace(ROUTE_JS_MARK, `${bootTag}\n${jsTags}`);
    out = firstPaintCss(out, urlPath);
    if (names.includes('home')) {
        out = out.replace('<body>', '<body class="ov-nav-overlay">');
        // The overlay must have its final height when the navigation mounts over the hero.
        const navStyles = [['navbar.css', ' id="openvibe-navbar-styles"'], ['ov-mark.css', ' id="ov-mark-css"']];
        // The first paint waits for the whole hero (12-29): painted while the page was still being read, the hero grew
        // under the reader in two or three steps (layout shift 0.27 at 1280 px, 4x slower), more often once the home's
        // lower part is folded and the first paint comes sooner. #live-count is the first element after the hero.
        out = out.replace('</head>', navStyles.map(([file, id]) =>
            `<link rel="stylesheet"${id} href="${versioned('/shared/' + file)}">`).join('\n') + '\n<link rel="expect" href="#live-count" blocking="render">\n</head>');
    }
    if (lateTags) out = out.replace('</head>', `    ${lateTags}\n</head>`);
    // The route's page markup, inline: a direct visit renders without a second round trip, and
    // crawlers get the same content they did when every page shipped in index.html.
    const reg = features();
    for (const name of names) {
        const frag = reg.features[name] && reg.features[name].fragment;
        if (!frag) continue;
        const body = fragment(frag);
        if (body == null) continue;
        const open = `<!--ov:fragment:${frag}-->`;
        const start = out.indexOf(open);
        const end = start === -1 ? -1 : out.indexOf('<!--/ov:fragment-->', start);
        if (start === -1 || end === -1) continue;
        out = out.slice(0, start) + body + out.slice(end + '<!--/ov:fragment-->'.length);
        out = out.replace(`data-fragment="${frag}">`, `data-fragment="${frag}" data-fragment-loaded="1">`);
    }
    // Only the first home document needs the first-frame fit (the later client fit handles soft visits). The words may
    // be filled by the SEO renderer after this; the fit measures the actual line in the first frame, which waits for the
    // blocking stylesheets and for #live-count (the hero read whole). It is registered above every stylesheet: an inline
    // script after one holds the parser until it arrives. Other routes lose the mark.
    out = out.replace('<!--ov:hero-first-fit-->', () => names.includes('home')
        ? `<script data-ov-first-fit>requestAnimationFrame(${firstFit.toString()});</script>` : '');
    // The network's footer, printed for this path (server/web/site-footer.js): every page carries every site's link.
    return siteFooter.fill(activePage(out, names, reg), urlPath);
}

/**
 * The route's own page is the one shown from the first paint. index.html marks the home page `active`, so a direct
 * visit to a channel, a VOD or the chat painted the home page (its hero and lists) until the router ran and swapped
 * pages — a flash of the wrong page and the largest layout shifts measured on the site (CLS 1.0 on a channel page,
 * 0.5 on a VOD, phone profile). The route's last feature with a page fragment names its section; the router's own
 * showPage() then finds it already active. The home page is a fragment too (inlined on "/" only), so on any other
 * route the shell carries its placeholder, not the hero and its <h1>.
 */
function activePage(html, names, reg) {
    const frag = [...names].reverse().map((n) => reg.features[n] && reg.features[n].fragment)
        .find((f) => f && html.includes(`class="page" data-fragment="${f}"`));
    if (!frag) return html;
    let out = html
        .replace('<section id="page-home" class="page active"', '<section id="page-home" class="page"')
        .replace(`class="page" data-fragment="${frag}"`, `class="page active" data-fragment="${frag}"`);
    // channel.css keys on body.on-channel (it was body:has(#page-channel.active); app-channel.js keeps it after this):
    // written here so the first paint of a channel has it (2026-11-19).
    if (frag === 'channel') out = out.replace(/<body(\s[^>]*)?>/i, (m, attrs) => (attrs && /\bclass="/.test(attrs) ? m.replace(/\bclass="/, 'class="on-channel ') : `<body${attrs || ''} class="on-channel">`));
    return out;
}

/**
 * The public routes whose first view critical-selectors.json was measured on (scripts/perf/critical-css.js): their shell
 * links the subset as the blocking stylesheet and the full style.css right after it, without blocking. Every other
 * route (the dashboard, settings, the broadcast desk, admin…) keeps style.css blocking, exactly as before.
 */
const FIRST_PAINT_ROUTES = /^\/(?:$|content|vods|clips|moments|rundown|chat|pastes|search)(?:[/?#]|$)|^\/@[A-Za-z0-9_]+\/?$|^\/(?:vod|clip)\/\d+\/?$/;
const STYLE_LINK = /<link rel="stylesheet" href="(\/css\/style\.css\?v=[A-Za-z0-9_.-]+)">/;
function firstPaintCss(html, urlPath) {
    const p = String(urlPath || '/').split(/[?#]/)[0] || '/';
    if (!FIRST_PAINT_ROUTES.test(p)) return html;
    const m = STYLE_LINK.exec(html);
    const core = m && hashOf(CORE_CSS);
    if (!core) return html;
    const full = m[1];
    return html.replace(m[0], `<link rel="stylesheet" href="${CORE_CSS}?v=${core}" data-ov-first-paint>
    <link rel="stylesheet" href="${full}" media="print" onload="this.media='all';this.onload=null">
    <noscript><link rel="stylesheet" href="${full}"></noscript>`);
}

/** GET /css/style.core.css (and every other subset in critical-css.js): the generated subset, immutable under its
 * current ?v=, short-cached otherwise. */
function serveCoreCss(req, res, next) {
    const c = critical.subset(req.path);
    if (!c) return next();
    const v = typeof req.query.v === 'string' ? req.query.v : '';
    if (v && v === c.hash) setImmutable(res); else setNoCache(res);
    res.type('text/css').send(c.css);
}

/** A page fragment's HTML (public/fragments/<name>.html), cached until the file changes. */
const _fragments = new Map();
function fragment(name) {
    if (!/^[a-z0-9-]+$/.test(name)) return null;
    const file = path.join(PUBLIC_DIR, 'fragments', `${name}.html`);
    let st;
    try { st = fs.statSync(file); } catch { return null; }
    const hit = _fragments.get(name);
    if (hit && hit.mtimeMs === st.mtimeMs) return hit.html;
    const raw = fs.readFileSync(file, 'utf8');
    const html = rewriteHtml(name === 'home' ? homeAppRow.fill(raw) : raw);
    _fragments.set(name, { html, mtimeMs: st.mtimeMs });
    return html;
}

/**
 * A rewritten HTML document from public/, cached until the file or any asset hash changes.
 * Returns { html, version } — `version` changes whenever the output could have changed.
 */

const docs = new Map(); // abs path -> { html, mtimeMs, gen, checkedAt, version }
function document(relPath) {
    const file = path.resolve(PUBLIC_DIR, relPath);
    if (!file.startsWith(PUBLIC_DIR + path.sep)) throw new Error('document outside public/');
    const now = Date.now();
    const cached = docs.get(file);
    const themeKey = themePaint.key();
    if (cached && cached.themeKey === themeKey && now - cached.checkedAt < RECHECK_MS) return cached;
    let st;
    try { st = fs.statSync(file); } catch { return cached || null; }
    // Touch every referenced hash so `generation` reflects the current files before comparing.
    if (cached && cached.mtimeMs === st.mtimeMs) {
        for (const ref of cached.refs) hashOf(ref);
        manifest();
        if (cached.gen === generation && cached.themeKey === themeKey) { cached.checkedAt = now; return cached; }
    }
    let raw = fs.readFileSync(file, 'utf8');
    const refs = new Set();
    raw.replace(REF_RE, (m, q, urlPath) => { refs.add(urlPath); return m; });
    const html = rewriteHtml(raw, !/^obs\//.test(relPath));
    const entry = { html, mtimeMs: st.mtimeMs, gen: generation, checkedAt: now, refs, themeKey, version: `${st.mtimeMs}:${generation}${themeKey ? `:${themeKey}` : ''}` };
    docs.set(file, entry);
    return entry;
}

/**
 * A report-only Content-Security-Policy for a rendered document: inline <script> elements are allowed
 * by the hash of their exact contents instead of 'unsafe-inline'. The enforced policy (helmet in
 * server/index.js) still allows unsafe-inline; this runs alongside it so violations are reported to
 * /api/csp-report before anything is enforced. Inline event handlers (onclick=…) are still allowed
 * here — they are the next thing to remove (SECURITY_AUDIT.md#3-content-security-policy-status).
 */
const _cspCache = new Map();
function cspReportOnly(html) {
    const key = html.length + ':' + crypto.createHash('sha1').update(html.slice(0, 20000)).digest('base64');
    const hit = _cspCache.get(key);
    if (hit) return hit;
    const hashes = new Set();
    const re = /<script(?![^>]*\bsrc=)([^>]*)>([\s\S]*?)<\/script>/gi;
    let m;
    while ((m = re.exec(html))) {
        if (/type="application\/(ld\+)?json"/i.test(m[1])) continue;
        hashes.add(`'sha256-${crypto.createHash('sha256').update(m[2], 'utf8').digest('base64')}'`);
    }
    const scriptHosts = "cdnjs.cloudflare.com cdn.jsdelivr.net https://openvibe.network https://static.cloudflareinsights.com";
    const policy = [
        // The shared navbar adds inline speculation rules (same-site prefetch); CSP 3 allows them with their own
        // keyword, not a hash (11-03: every guest's direct /broadcast load reported one).
        `script-src-elem 'self' 'inline-speculation-rules' ${[...hashes].join(' ')} ${scriptHosts}`,
        "script-src-attr 'unsafe-inline'",
        "object-src 'none'",
        "base-uri 'self'",
        "form-action 'self' https://openvibe.network https://www.paypal.com https://checkout.stripe.com",
        "frame-ancestors 'self' https://openvibe.network",
        'report-uri /api/csp-report',
    ].join('; ');
    _cspCache.set(key, policy);
    if (_cspCache.size > 200) _cspCache.delete(_cspCache.keys().next().value);
    return policy;
}

const IMMUTABLE = cache.IMMUTABLE;
function setImmutable(res) { res.setHeader('Cache-Control', IMMUTABLE); res.setHeader('CDN-Cache-Control', IMMUTABLE); }
function setNoCache(res) { res.setHeader('Cache-Control', 'no-cache'); res.setHeader('CDN-Cache-Control', 'no-store'); }

/**
 * Middleware for a static mount (`app.use('/js', versionedStatic('/js'), express.static(...))`).
 * Decides the cache policy from the hash, and serves an earlier release's bytes when asked for them.
 */
function versionedStatic(mount) {
    return (req, res, next) => {
        if (req.method !== 'GET' && req.method !== 'HEAD') return next();
        const v = typeof req.query.v === 'string' ? req.query.v : '';
        const urlPath = mount + decodeURIComponent(req.path);
        res.locals.ovVersioned = false;
        const small = servedSmall(urlPath);
        if (!v && !small) return next();
        const current = hashOf(urlPath, { fresh: true });
        if (current && v === current) {
            res.locals.ovVersioned = true;
            if (!small) return next();
            setImmutable(res);
            return sendSmall(res, next, resolveIn(PUBLIC_DIR, urlPath), urlPath, v);
        }
        const previous = v && current !== v ? findPrevious(urlPath, v) : null;
        if (previous) {
            setImmutable(res);
            res.set('X-OV-Asset', 'previous-release');
            if (small) return sendSmall(res, next, previous, urlPath);
            return res.sendFile(previous, (err) => { if (err && !res.headersSent) next(); });
        }
        if (small && current) { setNoCache(res); return sendSmall(res, next, resolveIn(PUBLIC_DIR, urlPath), urlPath); }
        return next();
    };
}

/** express.static `setHeaders` companion for versionedStatic. */
function staticHeaders(res) {
    if (res.locals && res.locals.ovVersioned) setImmutable(res);
    else setNoCache(res);
}

module.exports = {
    soonScripts,
    soonStyles,
    PUBLIC_DIR, MANIFEST_MARK, SHARED_LOADED,
    setSharedDir, hashOf, versioned, manifest, clientRelease, rewriteHtml, document, features, featuresFor, routeAssets, renderRoute, fragment, cspReportOnly,
    versionedStatic, sendSmall, servedSmall, servedBytes, staticHeaders, setNoCache, setImmutable, serveCoreCss, firstPaintCss, CORE_CSS, FIRST_PAINT_ROUTES,
    _findPrevious: findPrevious, _hashBytes: hashBytes,
};
