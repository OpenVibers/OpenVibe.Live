'use strict';
/**
 * "Your Twitch page", "Your YouTube broadcast", "Your Kick channel" in Chrome (public/js/page-there.js openSite,
 * public/css/features/page-there.css) at 390 and 1280 px, dark and light: the real script and stylesheets over the
 * kit, against a stub of the owner routes whose fields and check are the real site files
 * (server/profiles-elsewhere/twitch.js, youtube.js, kick.js). Never a real site, never the network.
 *
 *  - only the fields that site has (fields()): Twitch title, category and description; Kick title and category;
 *  - a missing permission is said before anything is typed: Link again, and the field it needs stays shut;
 *    Link again opens the sign-in that asks for that scope;
 *  - the limits are counted as you type and the problems are in plain words; Save waits until there are none;
 *  - Save sends only what changed; Take back puts one field back;
 *  - what the site has no API for is one quiet line;
 *  - YouTube without a broadcast says so plainly;
 *  - every save and take-back names the page it was shown (page_ref); when the YouTube broadcast is another one by
 *    then (409 page-moved), the screen shows the new one instead of keeping the old text to save over it;
 *  - no sideways scroll, every control a 44 px target.
 *
 * Fails without openSite (ovPageThere has only open); on 946a1bda, without page_ref (no save or take-back named the
 * page it was shown, and a refused one left the old broadcast's text on the screen to save again).
 *   ov test test/page-there-sites-chrome.test.js      (OV_PAGE_THERE_SHOTS=<dir> keeps screenshots)
 */
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const h = require('openvibe-shared/browser-harness');
const { gotoReady, afterPaint } = require('./helpers/chrome-ready');
if (process.env.OV_SKIP_BROWSER === '1' || !h.findChrome()) { console.log('page-there-sites-chrome: skipped (no Chrome)'); process.exit(0); }
const SITES = { twitch: require('../server/profiles-elsewhere/twitch'), youtube: require('../server/profiles-elsewhere/youtube'), kick: require('../server/profiles-elsewhere/kick') };

const root = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');
const shared = (p) => fs.readFileSync(path.join(root, 'node_modules/openvibe-shared', p), 'utf8');
let pages, versions, puts, backs, broadcast, refs;
const reset = () => {
    broadcast = false;
    refs = { twitch: 'twitch:777', kick: 'kick:3', youtube: 'youtube:5/b1' };
    backs = [];
    pages = { youtube: { name: 'Robot night', description: 'Line one\nLine two' }, twitch: { name: 'Robots tonight', category: 'Just Chatting', description: 'Old bio' }, kick: { name: 'Kick title', category: 'IRL' } };
    versions = { twitch: { name: 0, category: 0, description: 0 }, kick: { name: 0, category: 0 }, youtube: { name: 0, description: 0 } };
    puts = [];
};
reset();
const theme = (t) => t === 'light'
    ? '--bg-primary:#f6f7fa;--bg-card:#fff;--bg-hover:#eef1f6;--bg-input:#fff;--text-primary:#182033;--text-secondary:#4d566b;--border:#cbd2df;--accent:#0560b8;--danger-text:#b42318;--success-text:#146c2e;color-scheme:light'
    : '--bg-primary:#10131d;--bg-card:#181d2b;--bg-hover:#222838;--bg-input:#121624;--text-primary:#edf0f6;--text-secondary:#b2bdd1;--border:#394253;--accent:#4ea1ff;--danger-text:#ff8a80;--success-text:#6fdc8c;color-scheme:dark';
const html = (t) => `<!doctype html><html data-theme="${t}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<link rel="stylesheet" href="/style.css"><link rel="stylesheet" href="/kit.css"><link rel="stylesheet" href="/page-there.css">
<style>:root{${theme(t)}} body{margin:0;background:var(--bg-primary);color:var(--text-primary)}</style></head>
<body><main style="padding:16px"><p id="ready">Go live</p></main>
<script>window.__errs = []; addEventListener('error', (e) => __errs.push(e.message)); addEventListener('unhandledrejection', (e) => __errs.push(String(e.reason && (e.reason.message || e.reason.stack) || e.reason)));
window.__opened = []; window.open = (u) => { __opened.push(u); return null; };</script>
<script>window.api = async (p, o = {}) => { const r = await fetch('/api' + p, { method: o.method || 'GET', headers: { 'content-type': 'application/json' }, body: o.body ? JSON.stringify(o.body) : undefined });
const data = await r.json(); if (!r.ok) throw { status: r.status, message: data.error, data }; return data; };</script>
<script src="/page-there.js"></script></body></html>`;

const server = http.createServer((req, res) => {
    const files = { '/style.css': () => read('public/css/style.css'), '/kit.css': () => shared('kit.css'),
        '/page-there.css': () => read('public/css/features/page-there.css'), '/page-there.js': () => read('public/js/page-there.js') };
    const url = new URL(req.url, 'http://x');
    if (files[url.pathname]) { res.setHeader('Content-Type', url.pathname.endsWith('.css') ? 'text/css' : 'application/javascript'); return res.end(files[url.pathname]()); }
    if (!url.pathname.startsWith('/api/')) { res.setHeader('Content-Type', 'text/html'); return res.end(html(url.searchParams.get('theme') || 'dark')); }
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
        const json = body ? JSON.parse(body) : {};
        const send = (status, out) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(out)); };
        const m = /^\/api\/streams\/managed\/7\/elsewhere\/(\w+)(\/check|\/take-back)?$/.exec(url.pathname);
        if (!m) return send(404, { error: 'Not found' });
        const [, name, tail] = m, site = SITES[name];
        if (name === 'youtube' && req.method === 'GET' && !tail && !broadcast) return send(409, { error: 'There is no live or upcoming broadcast on YouTube: your title goes there when you go live.' });
        // The Twitch link has no user:edit: the description needs Link again (what server/profiles-elsewhere/index.js answers).
        const missing = name === 'twitch' ? [{ field: 'description', scope: 'user:edit' }] : [];
        if (req.method === 'GET' && !tail) {
            return send(200, { site: site.label, fields: site.fields(), page: pages[name], page_ref: refs[name], versions: versions[name], missing, no_api: site.noApi,
                ...(missing.length ? { relink_url: `/api/restream/oauth/${name}/start?managed_stream_id=7&scope=user%3Aedit` } : {}) });
        }
        if (req.method === 'POST' && tail === '/check') return send(200, { problems: site.check(json.field, json.value) });
        if (req.method === 'PUT' && !tail) {
            puts.push({ site: name, ...json });
            // What server/profiles-elsewhere/index.js answers when the page shown is not the one there now.
            if (json.page_ref !== refs[name]) return send(409, { error: `What you were shown on ${site.label} is not there any more. Read it again and then save.`, code: 'page-moved' });
            delete json.page_ref;
            for (const [k, v] of Object.entries(json)) { const p = site.check(k, v); if (p.length) return send(400, { error: p[0].words, problems: p }); }
            for (const [k, v] of Object.entries(json)) { versions[name][k]++; pages[name][k] = v; }
            return send(200, { changed: true, page: pages[name] });
        }
        if (req.method === 'POST' && tail === '/take-back') { backs.push({ site: name, ...json }); versions[name][json.field]--; pages[name][json.field] = 'Taken back'; return send(200, { changed: true, page: pages[name] }); }
        return send(404, { error: 'Not found' });
    });
});

const facts = (p) => p.evaluate(`(() => {
    const box = document.getElementById('ov-page-there'); if (!box) return null;
    const small = [...box.querySelectorAll('button, input, textarea, select')].filter((e) => e.getClientRects().length && !e.closest('[hidden]'))
        .filter((e) => e.getBoundingClientRect().height < 44).map((e) => (e.className || e.tagName) + ':' + Math.round(e.getBoundingClientRect().height));
    const need = box.querySelector('.pt-need');
    const v = (k) => { const i = box.querySelector('#pt-f-' + k); return i ? { value: i.value, disabled: i.disabled } : null; };
    return { open: box.open, title: box.querySelector('h2').textContent, labels: [...box.querySelectorAll('.pt-site-fields label')].map((l) => l.textContent),
        need: need.hidden ? '' : need.textContent, noApi: box.querySelector('.pt-no-api').textContent, noApiShown: box.querySelector('.pt-no-api').getClientRects().length > 0,
        name: v('name'), description: v('description'), count: (box.querySelector('[data-count="name"]') || {}).textContent || '',
        problem: (box.querySelector('[data-problem="name"]') || {}).textContent || '', save: box.querySelector('.pt-save').disabled,
        back: !!(box.querySelector('[data-back="name"]') || {}).hidden, status: box.querySelector('.pt-status').textContent, small,
        pageW: document.documentElement.scrollWidth, bodyOver: (() => { const b = box.querySelector('.ovk-sheet-body'); return b.scrollWidth - b.clientWidth; })(),
        errs: window.__errs };
})()`);
const shot = async (p, name) => {
    const dir = process.env.OV_PAGE_THERE_SHOTS;
    if (!dir) return;
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, `${name}.png`), Buffer.from((await p.send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false })).data, 'base64'));
};
const setName = (p, v) => p.evaluate(`(() => { const i = document.getElementById('pt-f-name'); i.value = ${JSON.stringify(v)}; i.dispatchEvent(new Event('input', { bubbles: true })); })()`);
const openSite = async (p, site) => { await p.evaluate(`ovPageThere.openSite(7, '${site}')`); };

(async () => {
    await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
    const base = `http://127.0.0.1:${server.address().port}`;
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-page-there-sites-'));
    const browser = await h.launch({ tmpDir: tmp, args: ['--no-proxy-server', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1'] });
    try {
        for (const width of [390, 1280]) for (const t of ['dark', 'light']) {
            reset();
            const at = `${width}/${t}`;
            const context = await browser.newContext();
            const p = await h.openPage(browser, context, { width, height: width === 390 ? 844 : 900 });
            await gotoReady(p, `${base}/?theme=${t}`, { mounted: '#ready' });
            assert.deepStrictEqual(await p.evaluate('ovPageThere.titles'), { twitch: 'Your Twitch page', youtube: 'Your YouTube broadcast', kick: 'Your Kick channel' });

            // Twitch: its three fields; the description's permission is said before anything is typed.
            await openSite(p, 'twitch');
            let f;
            await h.eventually(async () => { f = await facts(p); assert.ok(f && f.name && f.name.value === 'Robots tonight', JSON.stringify(f)); }, { timeout: 8000, every: 50 });
            await afterPaint(p, ['#ov-page-there']);
            f = await facts(p);
            assert.deepStrictEqual(f.errs, []);
            assert.strictEqual(f.title, 'Your Twitch page');
            assert.deepStrictEqual(f.labels, ['Stream title', 'Category', 'Channel description'], `${at}: only the fields Twitch has`);
            assert.strictEqual(f.need, 'Twitch needs one more permission before you can change your channel description here. Link Twitch again to give it.Link again');
            assert.deepStrictEqual(f.description, { value: 'Old bio', disabled: true }, `${at}: the field it needs stays shut`);
            assert.strictEqual(f.name.disabled, false);
            assert.strictEqual(f.noApi, 'Twitch has no way to edit panels from outside.');
            assert.ok(f.noApiShown);
            assert.strictEqual(f.count, '14 of 140 characters');
            assert.ok(f.save && f.back, 'nothing to save yet, and no Take back before a save');
            assert.ok(f.pageW <= width && f.bodyOver <= 0, `${at}: no sideways scroll (${f.pageW}, ${f.bodyOver})`);
            assert.deepStrictEqual(f.small, [], `${at}: every control is a 44 px target`);
            await shot(p, `twitch-${width}-${t}`);

            // The limit, counted as you type, in plain words; Save waits.
            await setName(p, 'R'.repeat(141));
            await h.eventually(async () => { f = await facts(p); assert.ok(f.problem, JSON.stringify(f)); }, { timeout: 4000, every: 50 });
            assert.strictEqual(f.count, '141 of 140 characters');
            assert.strictEqual(f.problem, 'The title is 141 characters; Twitch takes at most 140. Take out 1.');
            assert.ok(f.save, 'Save waits until Twitch would take it');
            await shot(p, `twitch-problem-${width}-${t}`);
            await setName(p, 'Robots, all night');
            await h.eventually(async () => { f = await facts(p); assert.ok(!f.problem && !f.save, JSON.stringify(f)); }, { timeout: 4000, every: 50 });

            // Save sends only what changed; Take back puts that field back.
            await p.evaluate(`document.querySelector('.pt-save').click()`);
            await h.eventually(async () => { f = await facts(p); assert.ok(/^Saved\. It is on Twitch now\.$/.test(f.status) && !f.back, f.status); }, { timeout: 4000, every: 50 });
            assert.deepStrictEqual(puts.at(-1), { site: 'twitch', name: 'Robots, all night', page_ref: 'twitch:777' }, 'only the title is sent, with the page it was shown');
            await p.evaluate(`document.querySelector('[data-back="name"]').click()`);
            await h.eventually(async () => { f = await facts(p); assert.ok(f.name.value === 'Taken back' && /back as before your last save/.test(f.status), f.status); }, { timeout: 4000, every: 50 });
            assert.deepStrictEqual(backs.at(-1), { site: 'twitch', field: 'name', page_ref: 'twitch:777' }, 'Take back names the page too');

            // Link again: the sign-in that asks for user:edit; the sheet steps aside for it.
            await p.evaluate(`[...document.querySelectorAll('.pt-need button')].find((b) => b.textContent === 'Link again').click()`);
            assert.deepStrictEqual(await p.evaluate('window.__opened'), ['/api/restream/oauth/twitch/start?managed_stream_id=7&scope=user%3Aedit']);
            await h.eventually(async () => assert.strictEqual(await p.evaluate(`!!document.getElementById('ov-page-there')`), false), { timeout: 4000, every: 50 });

            // Kick: a title and a category, nothing more, and no Link again when the link has its permission.
            await openSite(p, 'kick');
            await h.eventually(async () => { f = await facts(p); assert.ok(f && f.name && f.name.value === 'Kick title', JSON.stringify(f)); }, { timeout: 8000, every: 50 });
            assert.strictEqual(f.title, 'Your Kick channel');
            assert.deepStrictEqual(f.labels, ['Stream title', 'Category']);
            assert.strictEqual(f.need, '');
            assert.strictEqual(f.description, null, 'Kick takes no description from here');
            assert.strictEqual(f.noApi, 'Kick has no way to edit your channel description from outside.');
            assert.deepStrictEqual(f.small, [], `${at}: Kick, every control is a 44 px target`);
            assert.ok(f.pageW <= width && f.bodyOver <= 0, `${at}: Kick, no sideways scroll`);
            await shot(p, `kick-${width}-${t}`);

            // YouTube with no broadcast: said plainly, not as a failure.
            await openSite(p, 'youtube');
            await h.eventually(async () => { f = await facts(p); assert.ok(f && /no live or upcoming broadcast/.test(f.status), JSON.stringify(f)); }, { timeout: 8000, every: 50 });
            assert.strictEqual(f.title, 'Your YouTube broadcast');
            assert.strictEqual(await p.evaluate(`document.querySelector('.pt-status').dataset.kind`), '');
            assert.strictEqual(await p.evaluate(`document.querySelector('.pt-save').getClientRects().length`), 0, 'no Save with nothing to save');
            await shot(p, `youtube-none-${width}-${t}`);
            // With a broadcast: its title and its description, a box of several lines counted to 5000.
            broadcast = true;
            await openSite(p, 'youtube');
            await h.eventually(async () => { f = await facts(p); assert.ok(f && f.name && f.name.value === 'Robot night', JSON.stringify(f)); }, { timeout: 8000, every: 50 });
            assert.deepStrictEqual(f.labels, ['Broadcast title', 'Broadcast description']);
            assert.strictEqual(await p.evaluate(`document.querySelector('#pt-f-description').tagName + ' ' + document.querySelector('[data-count="description"]').textContent`), 'TEXTAREA 17 of 5000 characters');
            assert.strictEqual(f.need, '');
            assert.deepStrictEqual(f.small, [], `${at}: YouTube, every control is a 44 px target`);
            assert.ok(f.pageW <= width && f.bodyOver <= 0, `${at}: YouTube, no sideways scroll`);
            await setName(p, 'Robots <live>');
            await h.eventually(async () => { f = await facts(p); assert.strictEqual(f.problem, 'YouTube does not take < or > in the title. Leave them out.'); }, { timeout: 4000, every: 50 });
            await shot(p, `youtube-${width}-${t}`);
            // The broadcast shown ended and the next one is there: Save is refused, and the screen shows the next one.
            refs.youtube = 'youtube:5/b2';
            pages.youtube = { name: 'Next broadcast', description: 'Its own text' };
            await setName(p, 'Robots tonight on YouTube');
            await h.eventually(async () => { f = await facts(p); assert.ok(!f.problem && !f.save, JSON.stringify(f)); }, { timeout: 4000, every: 50 });
            await p.evaluate(`document.querySelector('.pt-save').click()`);
            await h.eventually(async () => { f = await facts(p); assert.ok(f.name.value === 'Next broadcast' && /not there any more/.test(f.status), JSON.stringify(f)); }, { timeout: 4000, every: 50 });
            assert.strictEqual(puts.at(-1).page_ref, 'youtube:5/b1', 'the save named the broadcast it was shown');
            assert.strictEqual(pages.youtube.name, 'Next broadcast', 'nothing went over the next broadcast');
            console.log(`page-there-sites-chrome ${at}: only each site's fields, Link again before typing, 44 px targets, no sideways scroll`);
            await context.dispose();
        }
    } finally {
        await browser.close();
        server.close();
        fs.rmSync(tmp, { recursive: true, force: true });
    }
    console.log('page-there-sites-chrome: ok');
})().catch((err) => { console.error(err); process.exit(1); });
