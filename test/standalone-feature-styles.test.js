'use strict';
// A standalone document does not run the route loader. Check the feature registry against its actual script and style tags.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const pub = path.join(__dirname, '..', 'public');
const features = JSON.parse(fs.readFileSync(path.join(pub, 'features.json'), 'utf8')).features;

// These pages use only the named part of a feature, not the UI that the particular stylesheet draws.
// Keep the exception at the exact page/feature/stylesheet (not an exemption for any future style or page).
const exceptions = new Map([
    ['kiosk.html|chatUI|/css/i18n-star.css', 'Kiosk uses chat-shared.js for its read-only messages and user context menu, not chat.js translation rows, channel captions or the home spotlight.'],
    ['kiosk.html|chatUI|/shared/ov-composer.css', 'Kiosk displays chat messages; it has no shared composer, mount script or chat input.'],
    ['popout-chat.html|chatUI|/shared/ov-composer.css', 'Pop-out retains its original chat textarea, picker and tools; neither shared composer script is loaded, and composer.js explicitly keeps the textarea without that mount.'],
]);

// Read documents, not the main-page fragments (which the route loader assembles). Include OBS browser sources as well
// as top-level public/*.html, so a newly added feature script in an overlay cannot silently shed its stylesheet.
const documents = (dir, prefix = '') => fs.readdirSync(dir, { withFileTypes: true }).flatMap(entry =>
    entry.isDirectory() ? (entry.name === 'fragments' ? [] : documents(path.join(dir, entry.name), prefix + entry.name + '/')) :
        entry.isFile() && entry.name.endsWith('.html') ? [prefix + entry.name] : []).sort();
const attr = (tag, name) => {
    const m = tag.match(new RegExp(`(?:^|\\s)${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s"'=<>\\x60]+))`, 'i'));
    return m ? m[1] ?? m[2] ?? m[3] : '';
};
// Local rooted paths and paths relative to the HTML file may both name a registry asset; ignore query and hash revisions.
function asset(value, file) {
    if (!value || /^(?:[a-z][a-z0-9+.-]*:|\/\/)/i.test(value)) return '';
    return path.posix.resolve('/', path.posix.dirname(file), value.split(/[?#]/, 1)[0]);
}
function tags(html, file) {
    const scripts = new Set(), styles = new Set();
    // A comment, JS string, or no-JS fallback is not a stylesheet loaded by a page that runs these scripts.
    html = html.replace(/<!--[\s\S]*?-->|<noscript\b[^>]*>[\s\S]*?<\/noscript>/gi, '');
    for (const m of html.matchAll(/<script\b([^>]*)>[\s\S]*?<\/script\s*>|<link\b([^>]*)>/gi)) {
        if (m[1] !== undefined) { const src = asset(attr(m[1], 'src'), file); if (src) scripts.add(src); }
        else if (attr(m[2], 'rel').toLowerCase().split(/\s+/).includes('stylesheet')) {
            const href = asset(attr(m[2], 'href'), file); if (href) styles.add(href);
        }
    }
    return { scripts, styles };
}

// Keep the scanner itself honest on the ordinary HTML forms and misleading non-stylesheet tags.
const sample = tags(`<!-- <link rel="stylesheet" href="/comment.css"> -->
    <script defer src='../js/feature.js?v=2'></script><script>const fake = '<link rel="stylesheet" href="/string.css">';</script>
    <link href=../css/feature.css?rev=1 rel=stylesheet><link rel="preload" href="/preload.css">
    <noscript><link rel="stylesheet" href="/fallback.css"></noscript>`, 'obs/sample.html');
assert.deepEqual([...sample.scripts], ['/js/feature.js']);
assert.deepEqual([...sample.styles], ['/css/feature.css']);

const pages = documents(pub), seenExceptions = new Set(), missing = [];
assert.ok(pages.includes('popout-chat.html') && pages.includes('index.html') && pages.includes('obs/chat.html'));
for (const file of pages) {
    const { scripts, styles } = tags(fs.readFileSync(path.join(pub, file), 'utf8'), file);
    for (const [name, feature] of Object.entries(features)) {
        const used = (feature.js || []).filter(src => scripts.has(src));
        if (!used.length) continue;
        for (const css of feature.css || []) {
            if (styles.has(css)) continue;
            const key = `${file}|${name}|${css}`;
            if (exceptions.has(key)) { seenExceptions.add(key); continue; }
            missing.push(`${file}: ${name} (${used.join(', ')}) needs ${css}`);
        }
    }
}
assert.deepEqual([...exceptions.keys()].filter(key => !seenExceptions.has(key)), [], 'Remove obsolete stylesheet exceptions');
assert.deepEqual(missing, [], 'Standalone documents must load styles of the features whose scripts they use');
console.log(`standalone feature styles: ${pages.length} documents, ${seenExceptions.size} narrowly explained omissions`);
