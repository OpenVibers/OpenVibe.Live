/**
 * Server-rendered channel, VOD and clip pages (server/seo/pages.js, roadmap 32.1/32.2): each has its
 * own title, description, canonical, Open Graph and JSON-LD, and a real HTML body that crawlers and
 * readers without JavaScript can use, whatever Accept header the client sends.
 *
 * It used to render only when Accept named text/html, so a crawler or tool sending *\/* got the home
 * page's title and canonical for /@finditfixit. Checked here, with the SEO middleware and the real
 * SPA fallback mounted as server/index.js mounts them (Media stubbed in-process, temp database):
 *   - /@user (a channel row or just an account) answers the same page for every Accept header and
 *     user agent, with its own head and body (its videos and clips link OpenVibe.Video, where /vod/:id
 *     and /clip/:id 301);
 *   - a channel's videos page with ?page=N links (rel prev/next), each page self-canonical, and a
 *     page past the end noindex with the canonical on page 1;
 *   - a 404 is noindex with no canonical and no home metadata; no other shell page claims the home
 *     page as its canonical;
 *   - without JavaScript the body is shown (and the empty app shell hidden); with it, the route
 *     still boots its feature scripts and the client hydrates as before.
 *
 *   node test/seo-ssr.test.js
 */
'use strict';
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const http = require('http');

process.env.NODE_ENV = 'test';
const quiet = console.log;
console.log = (...a) => { if (!/^\[/.test(String(a[0]))) quiet(...a); };
console.warn = () => {};
console.error = () => {};

const db = require('../server/db/database');
const auth = require('../server/auth/auth');
auth.optionalAuth = (req, res, next) => next();

const addUser = async (id, username, display, extra = '') => await db.getDb().prepare(
    `INSERT INTO users (id, username, display_name, email, password_hash, role, bio, created_at) OVERRIDING SYSTEM VALUE
     VALUES (?, ?, ?, ?, 'x', 'streamer', ?, '2025-01-01 00:00:00')`).run(id, username, display, `${username}@x`, extra);

// ── OpenVibe.Media stand-in ──
const media = require('../server/media-client');
const missing = () => new media.MediaApiError('not found', 404, { error: 'not found' });
let slow = 0;
let clipHook = null;
const day = (n) => new Date(Date.UTC(2026, 8, 1 + n)).toISOString().replace('T', ' ').slice(0, 19);
// Alice has 30 public VODs (100–129, newest first) and one private one.
const VODS = [];
for (let i = 0; i < 30; i++) VODS.push({ id: 100 + i, user_id: 3, title: `Build night ${100 + i}`, visibility: 'public', is_public: true, status: 'ready', duration_seconds: 3600 + i, created_at: day(30 - i) });
// The channel's ordinary example clip has a synthetic source stream, with its independent display policy stubbed.
const fixtureStream = 987654321;
VODS[0].stream_id = fixtureStream;
const streamPolicy = require('../server/media-proxy/hidden-streams');
const realIsHidden = streamPolicy.isHidden;
streamPolicy.isHidden = (id) => id === fixtureStream ? Promise.resolve(false) : realIsHidden(id);
VODS.push({ id: 199, user_id: 3, title: 'SECRET VOD', visibility: 'private', is_public: false, status: 'ready', duration_seconds: 60, created_at: day(40) });
// A stale Media username and a deleted account are never discovery channels; the Live id and account win.
VODS.push({ id: 150, user_id: 3, username: 'alice-old', title: 'Older recording', visibility: 'public', is_public: true, status: 'ready', duration_seconds: 60, created_at: day(0) });
VODS.push({ id: 151, user_id: 9, title: 'Deleted account recording', visibility: 'public', is_public: true, status: 'ready', duration_seconds: 60, created_at: day(0) });
const CLIPS = [
    { id: 200, user_id: 4, channel_user_id: 3, vod_id: 100, title: 'Bob clipped the saw', visibility: 'public', is_public: true, status: 'ready', auto_generated: false, start_time: 61.2, end_time: 81.2, duration_seconds: 20 },
    { id: 201, user_id: 3, channel_user_id: 3, vod_id: 100, title: 'Chat lost it', visibility: 'public', is_public: true, status: 'ready', auto_generated: true, start_time: 125, end_time: 150, duration_seconds: 25 },
];
const listed = (rows, q) => {
    const off = Number(q.offset) || 0, lim = Number(q.limit) || 50;
    return rows.slice(off, off + lim);
};
media.listVods = async (q = {}) => {
    if (slow) await new Promise((r) => setTimeout(r, slow));
    const rows = VODS.filter((v) => v.is_public && (q.user_id == null || String(v.user_id) === String(q.user_id)));
    return { vods: listed(rows, q).map((v) => ({ ...v })), total: rows.length };
};
media.listClips = async (q = {}) => {
    if (slow) await new Promise((r) => setTimeout(r, slow));
    if (clipHook) await clipHook(q);
    const rows = CLIPS.filter((c) => c.is_public
        && (q.user_id == null || String(c.user_id) === String(q.user_id))
        && (q.channel_user_id == null || String(c.channel_user_id) === String(q.channel_user_id))
        && (q.vod_id == null || String(c.vod_id) === String(q.vod_id))
        && (q.auto_generated == null || Number(c.auto_generated) === Number(q.auto_generated)));
    return { clips: listed(rows, q).map((c) => ({ ...c })), total: rows.length };
};
media.getVod = async (id) => { const v = VODS.find((x) => x.id === Number(id)); if (!v) throw missing(); return { ...v }; };
media.getClip = async (id) => { const c = CLIPS.find((x) => x.id === Number(id)); if (!c) throw missing(); return { ...c }; };
media.request = async () => { throw new media.MediaApiError('stubbed', 0, null); };
const pastesClient = require('../server/pastes-client');
pastesClient.listPastes = async () => ({ pastes: [] });
pastesClient.getPaste = async () => { throw missing(); };
require('../server/media-proxy/lookups').userPastes = async () => ({ pastes: [{ slug: 'alice-note', title: 'Alice notes', visibility: 'public', created_at: day(28) }], total: 1 });

// ── The app, mounted as server/index.js mounts it ──
const express = require('express');
const seo = require('../server/seo');
const pageStatus = require('../server/web/page-status');
const app = express();
app.use('/api/rundown', require('../server/rundown/routes'));
require('../server/web/video-handover').register(app);   // before SEO, as server/index.js mounts it
seo.register(app);
const agentApp = express();
require('../server/agent-pages').mount(agentApp);
app.use((req, res, next) => req.path.startsWith('/rundown') ? agentApp(req, res, next) : next());
const sendShell = require('../server/web/shell').createSendShell({
    shellHtml: seo.shellHtml,
    sendDocument: async () => false,
    assets: { setNoCache: (res) => res.setHeader('Cache-Control', 'no-cache'), cspReportOnly: () => '' },
});
app.get('*', pageStatus.spaFallback((res, urlPath) => sendShell(res, urlPath)));

let base;
function get(p, headers = {}) {
    return new Promise((resolve, reject) => {
        const req = http.request(base + p, { method: 'GET', headers }, (res) => {
            let body = '';
            res.on('data', (c) => { body += c; });
            res.on('end', () => resolve({ status: res.statusCode, body, cache: res.headers['cache-control'] || '', headers: res.headers }));
        });
        req.on('error', reject);
        req.end();
    });
}
const head = (html) => html.slice(0, html.search(/<\/head>/i));
const titleOf = (html) => ((head(html).match(/<title>([^<]*)<\/title>/) || [])[1] || '').replace(/&#39;/g, "'");
const descOf = (html) => ((head(html).match(/<meta name="description" content="([^"]*)">/) || [])[1] || '');
const canonicalsOf = (html) => [...head(html).matchAll(/<link rel="canonical" href="([^"]+)">/g)].map((m) => m[1]);
const robotsOf = (html) => [...head(html).matchAll(/<meta name="robots" content="([^"]+)">/g)].map((m) => m[1]);
const ldOf = (html) => {
    const scripts = [...head(html).matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)];
    assert.ok(scripts.length <= 1, 'one JSON-LD script');
    return scripts.flatMap((m) => JSON.parse(m[1])['@graph'] || []);
};
const bodyOf = (html) => ((html.match(/<div id="seo-prerender"[^>]*>([\s\S]*?)<\/div>\n/) || [])[1] || '');
const CLIENTS = [
    { name: 'no Accept (curl, monitors)', headers: {} },
    { name: 'Accept */*', headers: { accept: '*/*' } },
    { name: 'Googlebot', headers: { accept: 'text/html,application/xhtml+xml,application/signed-exchange;v=b3,*/*;q=0.8', 'user-agent': 'Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)' } },
    { name: 'a browser', headers: { accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8' } },
];

let failures = 0;
async function check(name, fn) {
    try { await fn(); quiet('  ✓', name); }
    catch (e) { failures++; quiet('  ✗', name, '\n     ', e.message); }
}

const server = http.createServer(app).listen(0, '127.0.0.1', async () => {
    await db.initDb();
    await addUser(3, 'alice', 'Alice', 'I stream woodworking.');
    await addUser(4, 'bob', 'Bob');
    await addUser(5, 'finditfixit', 'finditfixit', 'likes vintage video games');   // an account with no channel row
    await addUser(9, 'deleted-9', 'Deleted account');
    await db.run('UPDATE users SET deleted_at = ov_now() WHERE id = 9');
    await db.ensureChannel(3);
    base = `http://127.0.0.1:${server.address().port}`;
    quiet('Server-rendered pages');

    await check('verified profile pages use only the pinned Live account before hydration', async () => {
        const pages = require('../server/seo/pages');
        const identity = { userId: 3, username: 'alice', subject: 'usr_01JZ00000000000000000000D1' };
        const meta = await pages._pageMeta('/@alice', { identity });
        assert.ok(head(pages.render(meta, '/@alice')).includes('name="ov-channel-subject" content="' + identity.subject + '" data-channel="alice"'));
        assert.strictEqual(await pages._pageMeta('/@bob', { identity }), null, 'not the new owner of a stale address');
        assert.strictEqual(await pages._pageMeta('/@bob', { identity, query: { section: 'videos' } }), null);
    });

    await check('/@alice: its own title, canonical, OG and JSON-LD for every client', async () => {
        for (const c of CLIENTS) {
            const r = await get('/@alice', c.headers);
            assert.strictEqual(r.status, 200, c.name);
            assert.strictEqual(titleOf(r.body), 'Alice (@alice) — OpenVibe.Live', `${c.name}: ${titleOf(r.body)}`);
            assert.deepStrictEqual(canonicalsOf(r.body), ['https://openvibe.live/@alice'], c.name);
            assert.ok(r.body.includes('<meta property="og:url" content="https://openvibe.live/@alice">'), c.name);
            assert.ok(r.body.includes('<meta property="og:type" content="profile">'), c.name);
            assert.deepStrictEqual(robotsOf(r.body), ['index,follow'], c.name);
            assert.strictEqual(r.headers['x-robots-tag'], undefined, `${c.name}: an indexable page sends no X-Robots-Tag`);
            assert.ok(ldOf(r.body).some((n) => n['@type'] === 'ProfilePage' && n.mainEntity.name === 'Alice'), c.name);
        }
    });

    await check('/@alice: openvibe-shared/seo head (hreflang alternates, cache policy) and page summary', async () => {
        const r = await get('/@alice');
        assert.ok(head(r.body).includes('<link rel="alternate" hreflang="en" href="https://openvibe.live/@alice">'));
        assert.ok(head(r.body).includes('<link rel="alternate" hreflang="x-default" href="https://openvibe.live/@alice">'));
        assert.ok(/<section data-ov-summary hidden><h2>Alice \(@alice\) — OpenVibe\.Live<\/h2>/.test(r.body), 'shared page summary in the snapshot');
        assert.match(r.cache, /^public, max-age=\d+, must-revalidate$/);
    });

    await check('/@alice: a real body with its videos, ?page=N links, clips and AI Moments apart', async () => {
        const b = bodyOf((await get('/@alice')).body);
        // One <h1> a page (12-01): the channel shell's heading takes the name; the snapshot's is an <h2>.
        assert.ok(b.includes('<h2>Alice (@alice)</h2>'), b.slice(0, 300));
        const whole = (await get('/@alice')).body;
        assert.strictEqual((whole.match(/<h1\b/g) || []).length, 1, 'one <h1>');
        assert.ok(whole.includes('<h1 id="ch-display-name-offline">Alice (@alice)</h1>'), 'the shell heading names the channel');
        assert.strictEqual(((await get('/')).body.match(/<h1\b/g) || []).length, 1, 'the home page has one <h1> too');
        assert.ok(b.includes('I stream woodworking.'));
        for (let id = 100; id < 112; id++) assert.ok(b.includes(`https://openvibe.video/v/${id}"`), `VOD ${id} listed (on OpenVibe.Video)`);
        assert.ok(!b.includes('/v/112"'), 'page 1 holds 12 videos');
        // The length and the day are a machine-readable <time> around the words the page shows (12-27).
        assert.ok(/Build night 100<\/a> — <time datetime="[^"]+">1:00:00 · /.test(b), 'an hour-long video reads 1:00:00, in a time element');
        assert.ok(!b.includes('SECRET VOD'), 'no private VOD');
        assert.ok(b.includes('<a rel="next" href="https://openvibe.live/@alice?page=2">Older videos</a>'), 'next page link');
        assert.ok(b.includes('Page 1 of 3'));
        const clipsAt = b.indexOf('<h2>Clips</h2>'), aiAt = b.indexOf('<h2>AI Moments</h2>');
        assert.ok(clipsAt > 0 && aiAt > clipsAt, 'people\'s clips, then the AI\'s');
        assert.ok(b.slice(clipsAt, aiAt).includes('clipped by Bob'));
        assert.ok(b.slice(aiAt).includes('Chat lost it') && b.slice(aiAt).includes('AI clip'));
        const list = ldOf((await get('/@alice')).body).find((n) => n['@type'] === 'ItemList');
        assert.strictEqual(list.itemListElement.length, 14);
    });

    await check('channel rails contain twelve server-rendered links and ItemLists for each content type', async () => {
        const html = (await get('/@alice')).body;
        const rail = (id) => { const at = html.indexOf(`id="${id}"`); return html.slice(at, at + 2500); };
        assert.ok(rail('ch-vods-grid').includes('Build night 100'));
        assert.ok(rail('ch-clips-of-grid').includes('Bob clipped the saw'));
        assert.ok(rail('ch-pastes-grid').includes('Alice notes'), rail('ch-pastes-grid').slice(0, 320));
        assert.ok(html.includes('href="/@alice?section=pastes"'));
        assert.strictEqual(ldOf(html).filter((node) => node['@type'] === 'ItemList').length, 1, 'one ItemList per page, not one per rail');
    });

    await check('full lists are server-rendered, paginated and self-canonical', async () => {
        const first = (await get('/@alice?section=videos')).body;
        assert.deepStrictEqual(canonicalsOf(first), ['https://openvibe.live/@alice?section=videos']);
        // A page of the site: drawn in the shell's own section for it, shown from the first paint.
        assert.ok(first.includes('<section id="page-channel-list" class="page active"><div class="content-container ch-list-content" data-for="/@alice?section=videos">'));
        assert.ok(first.includes('Build night 100'));
        assert.ok(first.includes('rel="next"'));
        assert.ok(first.includes('id="app"'));
        const second = (await get('/@alice?section=videos&page=2')).body;
        assert.deepStrictEqual(canonicalsOf(second), ['https://openvibe.live/@alice?section=videos&amp;page=2']);
        assert.ok(second.includes('rel="prev"'));
        assert.ok(second.includes('Build night 112'));
        assert.ok((await get('/@alice?section=pastes')).body.includes('Alice notes'));
    });

    await check('/@alice?page=2 and ?page=3: self-canonical pages with prev/next; past the end is noindex', async () => {
        const p2 = (await get('/@alice?page=2')).body;
        assert.deepStrictEqual(canonicalsOf(p2), ['https://openvibe.live/@alice?page=2']);
        assert.ok(/page 2/.test(titleOf(p2)), titleOf(p2));
        const b2 = bodyOf(p2);
        assert.ok(b2.includes('/v/112"') && b2.includes('/v/123"') && !b2.includes('/v/111"'));
        assert.ok(b2.includes('<a rel="prev" href="https://openvibe.live/@alice">Newer videos</a>'));
        assert.ok(b2.includes('<a rel="next" href="https://openvibe.live/@alice?page=3">'));
        assert.ok(!b2.includes('<h2>AI Moments</h2>'), 'clips are on page 1 only');
        const b3 = bodyOf((await get('/@alice?page=3')).body);
        assert.ok(b3.includes('/v/129"') && !b3.includes('rel="next"'), 'the last page has no next link');
        const pastRes = await get('/@alice?page=9');
        const past = pastRes.body;
        assert.deepStrictEqual(robotsOf(past), ['noindex,follow']);
        assert.strictEqual(pastRes.headers['x-robots-tag'], 'noindex,follow');
        assert.deepStrictEqual(canonicalsOf(past), ['https://openvibe.live/@alice']);
        const junk = (await get('/@alice?page=abc')).body;
        assert.deepStrictEqual(canonicalsOf(junk), ['https://openvibe.live/@alice'], 'a non-number is page 1');
    });

    await check('/@finditfixit (an account with no channel row) gets its own page, not the home page', async () => {
        const r = await get('/@finditfixit', { 'user-agent': 'Googlebot/2.1' });
        assert.strictEqual(r.status, 200);
        assert.strictEqual(titleOf(r.body), 'finditfixit (@finditfixit) — OpenVibe.Live');
        assert.deepStrictEqual(canonicalsOf(r.body), ['https://openvibe.live/@finditfixit']);
        assert.ok(bodyOf(r.body).includes('likes vintage video games'));
    });

    await check('/@Alice names the channel\'s own spelling as canonical', async () => {
        assert.deepStrictEqual(canonicalsOf((await get('/@Alice')).body), ['https://openvibe.live/@alice']);
    });

    await check('a 404 is noindex, with no canonical and none of the home page\'s metadata', async () => {
        for (const p of ['/@nobody', '/vod/abc', '/clip/x1', '/no-such-page']) {
            for (const c of CLIENTS.slice(0, 3)) {
                const r = await get(p, c.headers);
                assert.strictEqual(r.status, 404, `${p} ${c.name}`);
                assert.deepStrictEqual(canonicalsOf(r.body), [], `${p}: no canonical`);
                assert.deepStrictEqual(robotsOf(r.body), ['noindex'], `${p}: noindex`);
                assert.strictEqual(r.headers['x-robots-tag'], 'noindex', `${p}: X-Robots-Tag`);
                assert.strictEqual(titleOf(r.body), 'Page not found — OpenVibe.Live', p);
                assert.ok(!/og:url|og:title|application\/ld\+json/.test(head(r.body)), `${p}: home OG/JSON-LD left in`);
                // One <h1> a page (12-01): the shell's when it has one (a channel path's), else the snapshot's.
                assert.ok(/<h[12]>Page not found<\/h[12]>/.test(bodyOf(r.body)), `${p}: a not-found body`);
                assert.strictEqual((r.body.match(/<h1\b/g) || []).length, 1, `${p}: one <h1>`);
                assert.ok(/<h1\b[^>]*>Page not found<\/h1>/.test(r.body), `${p}: the one <h1> says so`);
                assert.ok(!r.body.includes('SECRET VOD'));
            }
        }
    });

    await check('/chat and /search have their own title and canonical; search results are noindex (browser check, WS-Q task 3)', async () => {
        const chat = (await get('/chat')).body;
        assert.deepStrictEqual(canonicalsOf(chat), ['https://openvibe.live/chat']);
        assert.strictEqual(titleOf(chat), 'Free live chat rooms online | OpenVibe.Live');
        const search = (await get('/search?q=minecraft')).body;
        assert.deepStrictEqual(canonicalsOf(search), ['https://openvibe.live/search'], 'every query is the one search page');
        assert.ok(/<meta name="robots" content="noindex,follow">/.test(head(search)));
        assert.strictEqual((await get('/search?q=minecraft')).headers['x-robots-tag'], 'noindex,follow');
    });

    await check('/documentation and /updates have their own title, description and canonical (they repeated the home page\'s)', async () => {
        const homeDesc = descOf((await get('/')).body);
        for (const [path, title] of [['/documentation', 'API docs | OpenVibe.Live'], ['/updates', 'Updates | OpenVibe.Live']]) {
            const body = (await get(path)).body;
            assert.deepStrictEqual(canonicalsOf(body), [`https://openvibe.live${path}`], path);
            assert.strictEqual(titleOf(body), title);
            const desc = descOf(body);
            assert.ok(desc && desc !== homeDesc && desc.length <= 160, `${path}: ${desc}`);
        }
    });

    await check('the legal pages name themselves canonical and carry share tags', () => {
        // Since 12-24 they are openvibe-shared's (server/web/legal-pages.js); test/legal-pages.test.js reads them over HTTP.
        const { SITE, withLookBoot } = require('../server/web/legal-pages'), legal = require('openvibe-shared/legal');
        for (const kind of ['terms', 'privacy', 'dmca']) {
            const html = withLookBoot(legal.page(kind, SITE)), head = html.slice(0, html.indexOf('</head>'));
            assert.ok(head.includes(`<link rel="canonical" href="https://openvibe.live/${kind}">`), `${kind}: canonical`);
            assert.ok(head.includes(`<meta property="og:url" content="https://openvibe.live/${kind}">`), `${kind}: og:url`);
            assert.ok(/<meta property="og:title" content="[^"]+">/.test(head) && /<meta property="og:image" content="https:\/\/[^"]+">/.test(head), `${kind}: title and picture`);
            assert.ok(!/for the OpenVibe\b/.test(head), `${kind}: "for the OpenVibe" reads wrong`);
        }
    });

    await check('a live channel\'s shared link shows the stream as it is now and says so; the person keeps their avatar', async () => {
        await addUser(6, 'carol', 'Carol', 'I paint.');
        await db.run("UPDATE users SET avatar_url = 'https://openvibe.media/avatars/carol.png' WHERE id = 6");
        await db.run("INSERT INTO streams (user_id, title, protocol, is_live, thumbnail_url, started_at, last_heartbeat) VALUES (6, 'Painting a sunset', 'webrtc', 1, '/api/thumbnails/stream-9-1.jpg', ov_now(), ov_now())");
        const html = (await get('/@carol')).body;
        assert.ok(head(html).includes('<meta property="og:image" content="https://openvibe.live/api/thumbnails/stream-9-1.jpg">'), 'the live picture');
        assert.match(head(html), /<meta property="og:description" content="Live now: Painting a sunset\. I paint\.">/);
        const person = ldOf(html).flatMap((n) => (n['@graph'] || [n])).find((n) => n['@type'] === 'Person' || (n.mainEntity && n.mainEntity['@type'] === 'Person'));
        const p = person && (person['@type'] === 'Person' ? person : person.mainEntity);
        assert.ok(p, 'a Person node');
        assert.strictEqual(p.image, 'https://openvibe.media/avatars/carol.png', 'the person is still pictured by their avatar');
        assert.strictEqual(p.description, 'I paint.', 'and described by their bio');
        const video = ldOf(html).find((n) => n['@type'] === 'VideoObject');
        assert.ok(video, 'the currently live channel carries a VideoObject');
        assert.strictEqual(video.isLiveBroadcast, true);
        assert.ok(video.startDate);
        assert.deepStrictEqual(video.creator, { '@type': 'Person', name: 'Carol', url: 'https://openvibe.live/@carol' });
        assert.deepStrictEqual(video.author, video.creator);
        // The WebRTC player's library starts downloading with the page.
        assert.ok(head(html).includes('<link rel="modulepreload" href="/js/vendor/mediasoup-client-3.18.7.min.js">'), 'a live WebRTC channel preloads its player');
        assert.ok(!head(html).includes('hls-1.7.4'), 'and not the HLS one');
        assert.match((await get('/sitemap.xml')).body, /<video:live>yes<\/video:live>/);
        // An unlisted slot (migration 0078) is on no list: the sitemap reads the listed streams only.
        const hiddenSlot = Number((await db.run("INSERT INTO managed_streams (user_id, slug, title, protocol, stream_key, unlisted, created_at, updated_at) VALUES (6, 'quiet', 'Quiet', 'webrtc', 'seo-ssr-unlisted-key', true, ov_now(), ov_now()) RETURNING id")).lastInsertRowid);
        await db.run('UPDATE streams SET managed_stream_id = ? WHERE user_id = 6 AND is_live = 1', [hiddenSlot]);
        assert.ok(!(await get('/sitemap.xml')).body.includes('<video:live>'), 'an unlisted live stream is absent from the sitemap');
        await db.run('UPDATE streams SET managed_stream_id = NULL WHERE user_id = 6');
        await db.run('DELETE FROM managed_streams WHERE id = ?', [hiddenSlot]);
        await db.run('UPDATE streams SET is_live = 0, ended_at = ov_now() WHERE user_id = 6');
        const ended = (await get('/@carol')).body;
        assert.ok(!ldOf(ended).some((n) => n['@type'] === 'VideoObject'), 'ended stream is absent even when the live page was cached');
        // (The channel's own early script names the WebRTC library, and loads it only when its answer says live.)
        assert.ok(!head(ended).replace(require('../server/seo/pages').CHANNEL_EARLY, '').includes('/js/vendor/'), 'an offline channel preloads no player');
        // An RTMP stream plays as HLS: hls.js is preloaded only where the browser does not play HLS itself.
        await addUser(7, 'dave', 'Dave', 'I race.');
        await db.run("INSERT INTO streams (user_id, title, protocol, is_live, started_at, last_heartbeat) VALUES (7, 'Lap one', 'rtmp', 1, ov_now(), ov_now())");
        const rtmpHead = head((await get('/@dave')).body);
        assert.ok(rtmpHead.includes("canPlayType('application/vnd.apple.mpegurl')") && rtmpHead.includes("l.href='/js/vendor/hls-1.7.4.min.js'"), 'a live RTMP channel preloads hls.js where it will be used');
        // 12-10: as the player decides, the browser's own HLS only without MediaSource (an iPhone); Chrome says it plays HLS.
        assert.ok(rtmpHead.includes("typeof window.MediaSource!=='function'&&document.createElement('video').canPlayType("), 'native HLS skips the preload only without MediaSource');
        assert.ok(!rtmpHead.includes('modulepreload'), 'and not the WebRTC library');
        await db.run('UPDATE streams SET is_live = 0, ended_at = ov_now() WHERE user_id = 7');
        assert.ok(!(await get('/sitemap.xml')).body.includes('<video:live>'), 'ended stream is absent from the sitemap');
    });

    await check('a channel page asks for its own data with the page; an offline one preloads its own picture', async () => {
        const pages = require('../server/seo/pages');
        await addUser(8, 'erin', 'Erin', 'I knit.');
        await db.run("INSERT INTO channels (user_id, offline_screen_type, offline_screen_url) VALUES (8, 'image', '/data/offline/off-8-abc.webp')");
        const html = (await get('/@erin')).body;
        assert.ok(head(html).includes(pages.CHANNEL_EARLY), 'the early asks are in the head');
        // 11-29: as the page asks for it, its sized copies (server/web/offline-sizes.js), so a phone fetches one ~100 KB copy.
        assert.ok(head(html).includes('<link rel="preload" as="image" href="/data/offline/off-8-abc.webp" imagesrcset="/data/offline/off-8-abc.w480.webp 480w, /data/offline/off-8-abc.w828.webp 828w, /data/offline/off-8-abc.w1280.webp 1280w" imagesizes="(max-width: 900px) 100vw, calc(100vw - 360px)" fetchpriority="high">'), 'the offline picture is preloaded, sized');
        // 11-29: and drawn with the page in the offline screen (the page's largest paint; it waited for the channel's data).
        assert.ok(html.includes('<div class="ch-offline-screen" id="ch-offline-screen"><img class="ch-offline-media ch-offline-early" src="/data/offline/off-8-abc.webp" srcset="/data/offline/off-8-abc.w480.webp 480w, '), 'the offline picture is in the page');
        assert.ok(!head((await get('/@erin?page=2')).body).includes('__ovEarly'), 'only the first page');
        await db.run("UPDATE channels SET offline_screen_url = 'https://elsewhere.example/x.webp' WHERE user_id = 8");
        await db.run("UPDATE users SET bio = 'I knit a lot.' WHERE id = 8");
        pages._clearCache();
        const otherPage = (await get('/@erin')).body, other = head(otherPage);
        assert.ok(!other.includes('elsewhere.example'), 'a picture that is not an uploaded offline screen is not preloaded');
        assert.ok(!otherPage.includes('off-8-abc'), 'the page is rendered again (not the cached one)');
        assert.ok(!otherPage.includes('ch-offline-early'), 'nor drawn early');
        await db.run('UPDATE users SET is_banned = 1 WHERE id = 8');
        const banned = (await pages._pageMeta('/@erin'));
        assert.ok(!banned || (!banned.channelEarly && !banned.heroImage), 'a banned channel asks nothing early');
    });

    await check('the home page\'s JSON-LD lists are named by the snapshot\'s visible headings', async () => {
        const home = (await get('/')).body;
        const lists = ldOf(home).filter((n) => n['@type'] === 'ItemList');
        assert.ok(lists.length >= 1, 'at least one list');
        for (const l of lists) {
            assert.ok(['Live now', 'Recent VODs', 'Recent clips'].includes(l.name), l.name);
            assert.ok(bodyOf(home).includes(`<h2>${l.name}</h2>`), `${l.name} is a visible heading`);
            assert.ok(l.itemListElement.length && l.itemListElement.length <= 10);
        }
    });

    await check('the home page paints its first hero frame with the HTML, read when the page is sent (never cached with it)', async () => {
        const pages = require('../server/seo/pages');
        const frame = 'https://openvibe.media/o/med_01HEROFRAME';
        // Only a recording Media confirms public gives the page its first frame (server/home/routes.js heroShownMoments).
        const media = require('../server/media-client');
        const authority = media.rundownSourceAuthority;
        const owner = Number((await db.run("INSERT INTO users (username, password_hash) VALUES ('hero-frame-owner', 'x') RETURNING id")).lastInsertRowid);
        const stream = Number((await db.run('INSERT INTO streams (user_id) VALUES (?) RETURNING id', [owner])).lastInsertRowid);
        await db.run("INSERT INTO stream_history (stream_id, vod_id, kind, at_sec, end_sec) VALUES (?, 100, 'part', 0, 10)", [stream]);
        let audience = 'public';
        media.rundownSourceAuthority = async (streamId, vodId) => (streamId === stream && vodId === 100 ? { exists: true, visibility: audience } : null);
        const moment = { vodId: 100, offset: 5, title: 'x', thumbnail: frame, userId: owner, freshUntil: Date.now() + 10 * 60_000 };
        const layer = `<div class="hero-bg-layer active" style="background-image:linear-gradient(var(--hero-veil,rgba(0,0,0,0.5)),var(--hero-veil,rgba(0,0,0,0.5))),url(&quot;${frame}&quot;)"></div><div class="hero-bg-layer"></div>`;
        await db.setState('home_hero_moments', JSON.stringify({ moments: [moment] }));
        assert.ok(!('heroImage' in await pages._pageMeta('/')), 'the cached page never carries the frame');
        let home = (await get('/')).body;
        assert.ok(head(home).includes(`<link rel="preload" as="image" href="${frame}" fetchpriority="high">`), 'preloaded in the head');
        assert.ok(home.includes(layer), 'the first layer shows it');
        // The page is kept now; the owner makes the recording private: the next page sent has no frame.
        audience = 'private';
        home = (await get('/')).body;
        assert.ok(!home.includes('rel="preload" as="image"') && !home.includes('hero-bg-layer active'), 'a recording made private is not the first frame');
        audience = 'public';
        assert.ok((await get('/')).body.includes(layer), 'public again: painted again');
        // The job removes the moment (or its deadline passes): the next page sent has no frame.
        await db.setState('home_hero_moments', JSON.stringify({ moments: [] }));
        home = (await get('/')).body;
        assert.ok(!home.includes('rel="preload" as="image"') && !home.includes('hero-bg-layer active'), 'a removed moment is not painted from the kept page');
        await db.setState('home_hero_moments', JSON.stringify({ moments: [{ ...moment, freshUntil: Date.now() - 1 }] }));
        assert.ok(!(await get('/')).body.includes('hero-bg-layer active'), 'nor one past its deadline');
        // A thumbnail that is not a plain https URL is never written into the page.
        await db.setState('home_hero_moments', JSON.stringify({ moments: [{ ...moment, thumbnail: 'https://x.test/a")%3Bbackground:url("//evil' }] }));
        assert.strictEqual(await pages._homeHeroImage(), null);
        await db.setState('home_hero_moments', '{}');
        assert.ok(!(await get('/')).body.includes('rel="preload" as="image"'), 'no frame, no preload');
        media.rundownSourceAuthority = authority;
    });

    await check('no other shell page claims the home page as canonical; a slot names its channel', async () => {
        const dash = (await get('/dashboard')).body;
        assert.deepStrictEqual(canonicalsOf(dash), []);
        const slot = (await get('/@alice/main')).body;
        assert.deepStrictEqual(canonicalsOf(slot), ['https://openvibe.live/@alice']);
        const home = (await get('/')).body;
        assert.deepStrictEqual(canonicalsOf(home), ['https://openvibe.live/']);
    });

    await check('/vod/:id and /clip/:id answer a 301 to OpenVibe.Video for every client, the moment kept', async () => {
        for (const c of CLIENTS.slice(0, 3)) {
            const v = await get('/vod/100?t=125', c.headers);
            assert.deepStrictEqual([v.status, v.headers.location], [301, 'https://openvibe.video/v/100?t=125'], c.name);
            const k = await get('/clip/200', c.headers);
            assert.deepStrictEqual([k.status, k.headers.location], [301, 'https://openvibe.video/c/200'], c.name);
        }
    });

    await check('without JavaScript the body shows (with the site links) and the empty app shell is hidden', async () => {
        const html = (await get('/@alice')).body;
        assert.ok(head(html).includes('<noscript><style>#seo-prerender{position:static!important'), 'no-JS rule in the head');
        assert.ok(head(html).includes('#app{display:none!important}'));
        assert.ok(bodyOf(html).startsWith('<nav aria-label="OpenVibe.Live"><a href="/">OpenVibe.Live</a>'));
    });

    await check('the client still hydrates: the route boots its feature and the fragment is inlined', async () => {
        const html = (await get('/@alice')).body;
        const boot = html.match(/<script type="application\/json" id="ov-route-features">([^<]*)<\/script>/);
        assert.ok(boot && JSON.parse(boot[1]).includes('channel'), 'the channel feature boots');
        assert.ok(html.includes('/js/app.js'), 'the client router is loaded');
        assert.ok(html.includes('data-fragment="channel" data-fragment-loaded="1"'), 'the channel markup is inlined');
        const src = fs.readFileSync(path.join(__dirname, '../public/js/app.js'), 'utf8');
        assert.ok(/getElementById\('seo-prerender'\)\?\.remove\(\)/.test(src), 'the SPA removes the server body on boot');
    });

    await check('a slow Media never holds a channel page: rendered without its lists, cached briefly', async () => {
        slow = 4000;
        const t0 = Date.now();
        const r = await get('/@bob');
        const took = Date.now() - t0;
        slow = 0;
        assert.strictEqual(r.status, 200);
        assert.ok(took < 2500, `took ${took}ms`);
        assert.strictEqual(titleOf(r.body), 'Bob (@bob) — OpenVibe.Live');
        assert.ok(/max-age=30\b/.test(r.cache), r.cache);
    });

    await check('the sitemap lists the channel pages, named from Live\'s accounts (Media rows carry ids only)', async () => {
        const xml = await seo.buildSitemap();
        assert.ok(xml.includes('<loc>https://openvibe.live/@alice</loc>'), 'the channel with videos');
        assert.ok(!xml.includes('<loc>https://openvibe.live/vod/100</loc>'), 'recordings are listed by OpenVibe.Video, their canonical home');
        assert.ok(!xml.includes('/vod/199<'), 'no private VOD');
        assert.ok(!xml.includes('@alice-old<'), 'a stale Media username is not listed; the Live account names the channel');
        assert.ok(!xml.includes('@deleted-9<') && !xml.includes('/@deleted-9'), 'a deleted account is withdrawn from discovery');
        // An honest lastmod everywhere it can be known: list pages and channels their newest item, the rest the
        // release's commit time once server/index.js has set it.
        const newestVod = day(30).slice(0, 10);
        assert.ok(xml.includes(`<loc>https://openvibe.live/vods</loc><lastmod>${newestVod}</lastmod>`), 'the VOD list: its newest recording');
        assert.ok(/<loc>https:\/\/openvibe\.live\/@alice<\/loc><lastmod>\d{4}-\d{2}-\d{2}<\/lastmod>/.test(xml), 'a channel: its newest recording or clip');
        seo.setReleasedAt('2026-10-01T12:00:00Z');
        const withRelease = await seo.buildSitemap();
        assert.ok(withRelease.includes('<loc>https://openvibe.live/chat</loc><lastmod>2026-10-01</lastmod>'), 'a static page: the release\'s commit time');
        seo.setReleasedAt(null);
    });

    await check('cold/warm availability and both sitemap rebuild orders keep current available channels', async () => {
        const discovery = require('../server/seo/discovery');
        const handles = require('../server/auth/usernames');
        const accountData = require('../server/auth/account-data');
        const loc = (name) => `<loc>https://openvibe.live/@${name}</loc>`;

        // Warm page and sitemap caches, then delete an account through the account-data lifecycle: its channel
        // page and sitemap entry are withdrawn at once rather than surviving their caches.
        await addUser(10, 'tempuser', 'Temp User');
        VODS.push({ id: 160, user_id: 10, title: 'Temporary recording', visibility: 'public', is_public: true, status: 'ready', duration_seconds: 60, created_at: day(0) });
        discovery.invalidateChannels();
        assert.ok(bodyOf((await get('/@tempuser')).body).includes('Temp User'), 'channel page warmed before deletion');
        assert.ok((await get('/sitemap.xml')).body.includes(loc('tempuser')), 'sitemap warmed before deletion');
        await accountData.eraseUsers(db.getDb(), [10]);
        assert.strictEqual((await get('/@tempuser')).status, 404, 'deleted account page is withdrawn from the warm cache');
        const deletedXml = (await get('/sitemap.xml')).body;
        assert.ok(!deletedXml.includes('@tempuser') && !deletedXml.includes('@deleted-10'), 'deleted account is withdrawn from the warm sitemap');

        // A direct availability change still cannot be served from a warm sitemap, and the revalidation also
        // withdraws the matching cached channel page.
        await addUser(12, 'bannedlater', 'Banned Later');
        VODS.push({ id: 162, user_id: 12, title: 'Banned later recording', visibility: 'public', is_public: true, status: 'ready', duration_seconds: 60, created_at: day(1) });
        discovery.invalidateChannels();
        assert.ok(bodyOf((await get('/@bannedlater')).body).includes('Banned Later'));
        assert.ok((await get('/sitemap.xml')).body.includes(loc('bannedlater')));
        await db.run('UPDATE users SET is_banned = 1 WHERE id = 12');
        const afterBan = (await get('/sitemap.xml')).body;
        assert.ok(!afterBan.includes(loc('bannedlater')), 'banned account is withdrawn from the warm sitemap');
        const bannedPage = (await get('/@bannedlater')).body;
        assert.ok(bannedPage.includes('This account is suspended.'), 'the cached indexable channel page is invalidated after the availability check');
        assert.deepStrictEqual(robotsOf(bannedPage), ['noindex,follow']);

        // Ordinary renames while two sitemap builds overlap: the build that started first must not replace the
        // newer canonical channel, whichever build finishes first, in its response or in the cache.
        await addUser(11, 'racer', 'Racer');
        VODS.push({ id: 161, user_id: 11, title: 'Race recording', visibility: 'public', is_public: true, status: 'ready', duration_seconds: 60, created_at: day(1) });
        discovery.invalidateChannels();
        assert.ok((await get('/sitemap.xml')).body.includes(loc('racer')), 'racer listed before the rename races');

        let blockOnce = true;
        let reachFirst;
        let releaseFirst;
        const reached = new Promise((r) => { reachFirst = r; });
        const released = new Promise((r) => { releaseFirst = r; });
        clipHook = async () => {
            if (!blockOnce) return;
            blockOnce = false;
            reachFirst();
            await released;
        };
        const openGate = () => releaseFirst();

        discovery.invalidateChannels();
        const olderResponse = get('/sitemap.xml');
        await reached;
        await handles.syncUsername(11, 'racernewname');
        const newerBody = (await get('/sitemap.xml')).body;
        assert.ok(newerBody.includes(loc('racernewname')) && !newerBody.includes(loc('racer')), 'newer rebuild names the renamed channel');
        openGate();
        const olderBody = (await olderResponse).body;
        assert.ok(olderBody.includes(loc('racernewname')) && !olderBody.includes(loc('racer')), 'older response is settled with the latest canonical URL');
        const afterLateOlder = (await get('/sitemap.xml')).body;
        assert.ok(afterLateOlder.includes(loc('racernewname')) && !afterLateOlder.includes(loc('racer')), 'late older build does not replace the cache');

        // The same two renames with the older build released before a newer request: its response and the cache
        // still rebuild to the latest canonical URL.
        blockOnce = true;
        let reachSecond, releaseSecond;
        const secondReached = new Promise((r) => { reachSecond = r; });
        const secondReleased = new Promise((r) => { releaseSecond = r; });
        clipHook = async () => {
            if (!blockOnce) return;
            blockOnce = false;
            reachSecond();
            await secondReleased;
        };
        await handles.syncUsername(11, 'racertwo');
        const olderFirst = get('/sitemap.xml');
        await secondReached;
        await handles.syncUsername(11, 'racerthree');
        releaseSecond();
        const olderFirstBody = (await olderFirst).body;
        assert.ok(olderFirstBody.includes(loc('racerthree')) && !olderFirstBody.includes(loc('racertwo')), 'older build finishing first is refreshed before answering');
        const settledBody = (await get('/sitemap.xml')).body;
        assert.ok(settledBody.includes(loc('racerthree')) && !settledBody.includes(loc('racertwo')), 'cache settles on the latest canonical URL');
        clipHook = null;
    });

    await check('server/index.js sends the fallback shell through seo.shellHtml', () => {
        const src = fs.readFileSync(path.join(__dirname, '../server/index.js'), 'utf8');
        assert.ok(src.includes("require('./seo').shellHtml"));
        assert.ok(src.includes("app.get('*', require('./web/page-status').spaFallback((res, urlPath) => sendShell(res, urlPath)));"));
    });

    await check('/rundown: the server render carries the AI Today card, each highlight linked to its take', async () => {
        const today = require('../server/rundown/today');
        const orig = today.get;
        today.get = async () => ({ status: 'ready', date: new Date().toISOString().slice(0, 10), headline: 'Fridges and builds', summary: 'A day about fridges and one stubborn compiler.',
            highlights: [
                { take_id: 41, line: 'The fridge line', stream_id: 2981, username: 'goosely', topic: 'Fridges', url: '/rundown/e/2981#rd-take-41' },
                { take_id: 42, line: 'It compiles at last', stream_id: 2982, username: 'ann', topic: 'Rust builds', url: '/rundown/e/2982#rd-take-42' },
            ] });
        try {
            const r = await get('/rundown');
            assert.strictEqual(r.status, 200);
            assert.ok(r.body.includes('Today&#39;s rundown'), 'the card title');
            assert.ok(r.body.includes('Fridges and builds'));
            assert.ok(r.body.includes('A day about fridges and one stubborn compiler.'));
            assert.ok(r.body.includes('href="/rundown/e/2981#rd-take-41"'), 'the first highlight links to its take');
            assert.ok(r.body.includes('href="/rundown/e/2982#rd-take-42"'), 'the second highlight links to its take');
        } finally { today.get = orig; }
    });

    await check('Rundown HTML, Markdown and day JSON withhold the Today card after withdrawal', async () => {
        const today = require('../server/rundown/today');
        const date = today.utcDay();
        const stream = (await db.run("INSERT INTO streams (user_id, title, protocol) VALUES (3, 'Workshop', 'rtmp') RETURNING id")).lastInsertRowid;
        const addTake = async () => (await db.run(`INSERT INTO rundown_segments (stream_id, user_id, start_sec, end_sec, title, what, said_at)
            VALUES (?, 3, 0, 10, 'Take', 'Paint', ?) RETURNING id`, [stream, date + ' 09:00:00'])).lastInsertRowid;
        const take = await addTake();
        const other = await addTake();   // the summary drew on it too, though it is no highlight
        await db.setSetting(today.KEY(date), JSON.stringify({ status: 'ready', version: today.CARD_VERSION, date, take_ids: [take, other],
            headline: 'Workshop card', summary: 'Paint dried.', highlights: [{ take_id: take, stream_id: stream, line: 'Dry paint' }] }));
        const twins = [
            ['/rundown.md', {}],
            ['/rundown?format=markdown', {}],
            ['/rundown/', { accept: 'text/markdown' }],
            ['/rundown/.md', {}],
        ];
        const tags = new Map();
        for (const [path, headers] of twins) {
            const live = await get(path, headers);
            assert.equal(live.status, 200, path);
            assert.match(live.headers['content-type'], /^text\/markdown/, path);
            assert.match(live.body, /Workshop card/, path);
            tags.set(path, live.headers.etag);
            assert.equal(live.cache, 'no-store', path);
            assert.ok(live.headers.etag, path);
            const cached = await get(path, { ...headers, 'if-none-match': live.headers.etag });
            assert.equal(cached.status, 304, path);
            assert.equal(cached.cache, 'no-store', path);
            for (const query of ['topic=paint', 'q=paint', 'page=2', 'topic=paint&topic=', 'topic[]=paint']) {
                const filtered = await get(path + (path.includes('?') ? '&' : '?') + query, headers);
                assert.equal(filtered.status, 200, path);
                assert.match(filtered.headers['content-type'], /^text\/markdown/, path);
                assert.ok(!filtered.body.includes('Workshop card'), path + ' with ' + query);
            }
        }
        assert.match((await get('/rundown')).body, /Workshop card/);
        require('../server/seo/pages')._clearCache();
        const aliases = ['/rundown/topics', '/rundown?page=2&topic=paint', '/rundown?page=2&sort=new'];
        for (const path of aliases) assert.equal((await get(path)).status, 200, path);
        for (const [withdraw, restore] of [
            ["UPDATE rundown_segments SET status='out' WHERE id=?", "UPDATE rundown_segments SET status='live' WHERE id=?"],
            ['DELETE FROM rundown_segments WHERE id=?', null],
        ]) {
            await db.run(withdraw, [other]);
            for (const [path, headers] of twins) {
                const withdrawn = await get(path, { ...headers, 'if-none-match': tags.get(path) });
                assert.equal(withdrawn.status, 200, path);
                assert.match(withdrawn.headers['content-type'], /^text\/markdown/, path);
                assert.doesNotMatch(withdrawn.body, /Workshop card/, path);
            }
            assert.doesNotMatch((await get('/rundown')).body, /Workshop card/, 'a contributing take withdrawn or deleted: no server-rendered card');
            for (const path of aliases) assert.doesNotMatch((await get(path)).body, /Workshop card/, path);
            assert.equal(JSON.parse((await get('/api/rundown/day/today')).body).today, null, 'and none in the day JSON');
            if (restore) {
                await db.run(restore, [other]);
                assert.match((await get('/rundown')).body, /Workshop card/);
            }
        }
        await db.run("UPDATE rundown_segments SET status='live' WHERE id=?", [take]);
        await db.setSetting(today.KEY(date), JSON.stringify({ status: 'ready', version: today.CARD_VERSION, date, take_ids: [take],
            headline: 'Workshop card', summary: 'Paint dried.', highlights: [{ take_id: take, stream_id: stream, line: 'Dry paint' }] }));
        assert.match((await get('/rundown')).body, /Workshop card/);
        assert.equal(JSON.parse((await get('/api/rundown/day/today')).body).today.highlights[0].display_name, 'Alice');
        await db.run("UPDATE rundown_segments SET status='hidden' WHERE id=?", [take]);
        assert.doesNotMatch((await get('/rundown')).body, /Workshop card/);
        assert.equal(JSON.parse((await get('/api/rundown/day/today')).body).today, null);
    });

    await check('pre-reuse only: N-1 and outages keep the ordinary public channel, never a bound link or denied name', async () => {
        const network = require('../server/net/network-json');
        const sid = 'usr_01JZ00000000000000000000D1';
        const compat = express();
        compat.use(require('../server/auth/usernames').channelGuard);
        compat.use((req, res, next) => {
            if (req.liveIdentity) res.set('X-Test-Identity', 'yes');
            next();
        });
        compat.use('/api/streams', require('../server/streaming/routes'));
        compat.use(app); // exact SEO renderer and fallback shell exercised above
        const srv = http.createServer(compat);
        await new Promise(r => srv.listen(0, '127.0.0.1', r));
        const url = 'http://127.0.0.1:' + srv.address().port;
        let reply = 400;
        network._setNetwork({ async json() {
            if (typeof reply === 'number') throw Object.assign(new Error('resolver'), { status: reply });
            if (reply instanceof Error) throw reply;
            return reply;
        } });
        const request = async (path, status, method = 'GET') => {
            const r = await fetch(url + path, { method, redirect: 'manual' });
            assert.strictEqual(r.status, status, method + ' ' + path + ' got ' + r.status);
            assert.strictEqual(r.headers.get('cache-control'), 'no-store');
            assert.strictEqual(r.headers.get('location'), null);
            assert.strictEqual(r.headers.get('x-test-identity'), null);
            const body = await r.text();
            if (method === 'HEAD') assert.strictEqual(body, '');
            else if (status !== 200) assert.strictEqual(body, status === 404 ? 'Channel not found' : 'Channel temporarily unavailable');
            return body;
        };
        try {
            delete process.env.NETWORK_USERNAME_ENABLED;
            delete process.env.LIVE_NETWORK_HANDLES;
            delete process.env.LIVE_LEGACY_PROFILE_STRICT;
            for (reply of [400, 404, 429, 502, 503]) {
                assert.strictEqual(titleOf(await request('/@alice', 200)), 'Alice (@alice) — OpenVibe.Live');
                await request('/@Alice/?sub=cancel', 200, 'HEAD');
            }
            for (const setting of ['1', '', 'unknown']) {
                process.env.LIVE_LEGACY_PROFILE_STRICT = setting;
                await request('/@alice?strict=0', 503);
            }
            delete process.env.LIVE_LEGACY_PROFILE_STRICT;
            for (const setting of ['1', '', 'unknown']) {
                process.env.NETWORK_USERNAME_ENABLED = setting;
                await request('/@alice', 503);
            }
            delete process.env.NETWORK_USERNAME_ENABLED;
            for (const setting of ['1', 'off', '']) {
                process.env.LIVE_NETWORK_HANDLES = setting;
                await request('/@alice', 503);
            }
            process.env.LIVE_NETWORK_HANDLES = '0';
            const baseline = await get('/@Alice/?sub=success');
            const legacy = { current: 'alice', subject_id: sid, network_id: 57, renamed: false };
            for (reply of [400, 401, 403, 404, 429, 502, legacy, 503, Object.assign(new Error('timeout'), { name: 'TimeoutError' }),
                new TypeError('fetch failed', { cause: Object.assign(new Error('offline'), { code: 'ECONNREFUSED' }) })]) {
                const body = await request('/@Alice/?sub=success', 200);
                assert.strictEqual(titleOf(body), titleOf(baseline.body));
                assert.deepStrictEqual(canonicalsOf(body), ['https://openvibe.live/@alice']);
                assert.ok(body.includes('id="ch-display-name-offline">Alice (@alice)</h1>'));
                assert.ok(head(body).includes('__ovEarly') && !head(body).includes('<meta name="ov-channel-subject"'));
                assert.ok(!body.includes('SECRET VOD'));
                await request('/@alice', 200, 'HEAD');
            }
            reply = 400;
            await request('/@alice', 200);
            await request('//@@ALICE///', 200);
            assert.strictEqual(titleOf(await request('/@finditfixit', 200)), 'finditfixit (@finditfixit) — OpenVibe.Live');
            const hydrated = await fetch(url + '/api/streams/channel/Alice?pollOnly=1').then(r => r.json());
            assert.strictEqual(hydrated.channel?.username, 'alice');
            assert.strictEqual(hydrated.channel?.stream_key, undefined);
            await db.run("INSERT INTO username_history (user_id, old_username, new_username) VALUES (3, 'Alice', 'away')");
            await request('/@Alice', 200); // a return by the same person is not a reassignment
            await request('/@not_here', 404);
            await request('/@alice?ov_subject=', 404);
            await request('/@alice?ov_subject=' + sid, 503);
            await request('/u/' + sid, 503);
            await db.run('UPDATE users SET is_banned = 1 WHERE id = 4');
            await request('/@bob', 404);
            reply = 404;
            await request('/@not_here', 404);
            await request('/@bob', 404);
            await request('/@alice?ov_subject=' + sid, 404);
            await request('/u/' + sid, 404);
            await request('/@alice', 200);
            reply = { ...legacy, legacy_link: false };
            await request('/@alice', 404); // an explicit denial is never generic absence
            reply = 404;
            process.env.LIVE_LEGACY_PROFILE_STRICT = '1';
            await request('/@alice', 404);
            delete process.env.LIVE_LEGACY_PROFILE_STRICT;
            await db.run("INSERT INTO linked_accounts (user_id, service, service_user_id, service_username) VALUES (3, 'twitch', '77', 'Alice')");
            await request('/@alice', 200); // an unrelated platform is not a Network account
            await db.run("INSERT INTO linked_accounts (user_id, service, service_user_id, service_username) VALUES (3, 'network', '57', 'Dave')");
            await request('/@alice', 404); // a link without a subject is still a link
            await request('/@dave', 404); // handle still associated with another account
            await db.run("UPDATE users SET deleted_at = ov_now() WHERE id = 6");
            await request('/@carol', 404);
            await request('/@finditfixit', 200);
            await db.run("INSERT INTO subject_projection (subject_id, revision, username, role) VALUES (?, 1, 'FindItFixIt', 'user')", [sid]);
            await request('/@finditfixit', 404); // projection without a matching link
            for (reply of [{ ...legacy, legacy_link: false }, { ...legacy, banned: true }, { ...legacy, suppressed: true }]) {
                await request('/@alice', 404);
                process.env.LIVE_LEGACY_PROFILE_STRICT = '1';
                await request('/@alice', 404);
                delete process.env.LIVE_LEGACY_PROFILE_STRICT;
            }
            for (reply of [new SyntaxError('bad JSON'),
                { ...legacy, legacy_link: 'true' },
                { ...legacy, legacy_link: true, subject_id: 'invalid' }]) await request('/@alice', 503);
        } finally {
            network._setNetwork(null);
            srv.close();
        }
    });

    server.close();
    quiet(failures ? `\n${failures} check(s) failed` : '\nseo ssr: all checks passed');
    process.exit(failures ? 1 : 0);
});
