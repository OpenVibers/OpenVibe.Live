'use strict';
// Task BT (12-17, owner): a channel's offline player box at desktop width is as wide as the column, its banner fills
// the box (object-fit: cover, centred) and "Most watched" is centred in it. In real Chrome on the real channel page
// (/@maticus, seeded offline with a 4:3 banner image and fixture most-watched + discover data), at 1900 and 1280 px
// with the chat sidebar open and closed and at 390 px:
//   - the offline box's left/right edges equal the "While Maticus is away" bar's and it spans the column (not sized
//     from 70vh x 16/9, which left it narrower than the header and away bar);
//   - the banner image covers the box edge to edge (object-fit: cover, centred; pixels at both sides are the banner,
//     never the dark letterbox bars a 4:3 picture got inside the 16:9 box);
//   - the Most watched strip (#1 VOD, #1 Clip) is centred inside the box;
//   - the page has no horizontal overflow (also when closing the chat sidebar widens the main column).
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const h = require('openvibe-shared/browser-harness');
const sharp = require('sharp');
const crawl = require('./security-crawl');
const { afterPaint, gotoReady, localChromeArgs } = require('./helpers/chrome-ready');

if (process.env.OV_SKIP_BROWSER === '1' || !h.findChrome()) { console.log('channel-offline-box-chrome: skipped (no Chrome)'); process.exit(0); }

const BANNER = { r: 59, g: 130, b: 246 };
const SEED = `(async () => {
    const db = require('./server/db/database');
    await db.initDb();
    await db.createUser({ username: 'maticus', display_name: 'Maticus', stream_key: 'maticus'.padEnd(32, '0') });
    const mat = await db.get('SELECT id FROM users WHERE username = ?', ['maticus']);
    await db.ensureChannel(mat.id);
    await db.updateChannel(mat.id, {
        title: 'Maticus live', category: 'Minecraft', description: 'Building and talking.',
        offline_screen_type: 'image', offline_screen_url: '/data/offline/off-maticus.webp',
    });
    await db.createUser({ username: 'otherlive', display_name: 'Other Live', stream_key: 'otherlive'.padEnd(32, '0') });
    const other = await db.get('SELECT id FROM users WHERE username = ?', ['otherlive']);
    await db.ensureChannel(other.id);
    await db.createStream({ user_id: other.id, title: 'Other person live now', category: 'irl', protocol: 'rtmp' });
    return { matId: Number(mat.id), otherId: Number(other.id) };
})()`;

const near = (a, b, eps = 1.5) => Math.abs(a - b) <= eps;

async function facts(p) {
    return p.evaluate(`(() => {
        const rect = (e) => { if (!e) return null; const b = e.getBoundingClientRect(); return { left: b.left, right: b.right, top: b.top, bottom: b.bottom, width: b.width, height: b.height }; };
        const screenEl = document.getElementById('ch-offline-screen');
        const mediaEl = screenEl && screenEl.querySelector('.ch-offline-media');
        const awayEl = document.querySelector('#ch-discover .dsc-wrap');
        const cycEl = document.querySelector('.off-cyc');
        const sidebar = document.getElementById('offline-global-chat');
        const mediaCS = mediaEl ? getComputedStyle(mediaEl) : null;
        const cards = [...document.querySelectorAll('.off-top-card')];
        return {
            path: location.pathname,
            name: (document.getElementById('ch-display-name-offline') || {}).textContent || '',
            awayText: ((document.querySelector('#ch-discover .dsc-wrap .dsc-toggle-text b') || {}).textContent || '').trim(),
            screen: rect(screenEl), media: rect(mediaEl), away: rect(awayEl),
            header: rect(document.getElementById('ch-offline-header')),
            main: rect(document.querySelector('#ch-offline-area .stream-main')),
            cyc: rect(cycEl), cycBody: rect(document.getElementById('off-cyc-body')),
            cards: cards.map((e) => ({ label: ((e.querySelector('.off-top-rank') || {}).textContent || '').trim(), rect: rect(e) })),
            mediaFit: mediaCS && mediaCS.objectFit,
            mediaPos: mediaCS && mediaCS.objectPosition,
            natural: mediaEl ? [mediaEl.naturalWidth, mediaEl.naturalHeight] : null,
            sidebar: { display: sidebar ? getComputedStyle(sidebar).display : null, rect: rect(sidebar) },
            screenScroll: screenEl ? { sw: screenEl.scrollWidth, cw: screenEl.clientWidth } : null,
            doc: { sw: document.documentElement.scrollWidth, cw: document.documentElement.clientWidth },
        };
    })()`);
}

async function verify(p, width, closed) {
    const label = `${width}${closed ? ' closed' : ' open'}`;
    await h.eventually(async () => {
        const s = await p.evaluate(`(() => {
            const ch = document.getElementById('page-channel');
            const img = document.querySelector('#ch-offline-screen .ch-offline-media');
            return {
                ready: !!(ch && ch.classList.contains('ch-ready')),
                img: !!(img && img.complete && img.naturalWidth > 0),
                away: !!document.querySelector('#ch-discover .dsc-wrap'),
                cyc: !!document.querySelector('.off-cyc'),
                cards: document.querySelectorAll('.off-top-card').length,
            };
        })()`);
        assert.ok(s.ready && s.img && s.away && s.cyc && s.cards === 2, `${label}: the real offline channel page rendered (${JSON.stringify(s)})`);
    }, { timeout: 15000 });
    await p.evaluate("window.scrollTo({ top: 0, left: 0, behavior: 'instant' })");
    await afterPaint(p);
    const f = await facts(p);

    assert.strictEqual(f.path, '/@maticus', `${label}: real channel route`);
    assert.strictEqual(f.name.trim(), 'Maticus', `${label}: channel header rendered`);
    assert.ok(/While Maticus is away/.test(f.awayText), `${label}: real away bar rendered (${JSON.stringify(f.awayText)})`);
    assert.ok(f.screen && f.media && f.away && f.main && f.header && f.cyc, `${label}: offline box, banner, away bar and Most watched present`);

    // 1. The box is the column width: same left/right edges as the away bar (and nearly the header's full edge),
    // not the 70vh x 16/9 thumbnail-derived width that left a dark empty band on the right.
    assert.ok(near(f.screen.left, f.away.left), `${label}: offline box left edge equals the away bar's (${f.screen.left} vs ${f.away.left})`);
    assert.ok(near(f.screen.right, f.away.right), `${label}: offline box right edge equals the away bar's (${f.screen.right} vs ${f.away.right})`);
    assert.ok(near(f.screen.width, f.away.width, 2), `${label}: offline box width equals the away bar's (${f.screen.width} vs ${f.away.width})`);
    assert.ok(f.screen.width >= f.main.width - 30, `${label}: offline box spans the column (${f.screen.width} of ${f.main.width}, gutters ${((f.main.width - f.screen.width) / 2).toFixed(1)} px)`);
    assert.ok(f.screen.left - f.header.left <= 16 && f.header.right - f.screen.right <= 16, `${label}: box sits in the header's column`);
    if (width > 1180) {
        if (closed) assert.strictEqual(f.sidebar.display, 'none', `${label}: chat sidebar closed`);
        else assert.notStrictEqual(f.sidebar.display, 'none', `${label}: chat sidebar open`);
    }

    // 2. The banner covers the box, centred, edge to edge: a 4:3 picture inside the wide box must crop, not letterbox.
    assert.strictEqual(f.mediaFit, 'cover', `${label}: banner uses object-fit: cover`);
    assert.ok(/^(50% 50%|center center)$/.test(String(f.mediaPos)), `${label}: banner is centred (${f.mediaPos})`);
    assert.ok(f.natural && f.natural[0] > 0 && f.natural[1] > 0, `${label}: banner image loaded`);
    assert.ok(f.media.width >= f.screen.width - 2, `${label}: banner element fills the box width (${f.media.width} vs ${f.screen.width})`);
    assert.ok(f.natural[0] / f.natural[1] < f.media.width / f.media.height - 0.1, `${label}: fixture banner is narrower than the box so contain would letterbox it`);
    assert.ok(!f.screenScroll || f.screenScroll.sw <= f.screenScroll.cw + 1, `${label}: the box itself does not overflow sideways`);

    // Pixel check: both sides of the box at the banner's upper quarter are the banner colour (not the dark stage).
    const lx = Math.round(f.screen.left + 12), rx = Math.round(f.screen.right - 12);
    const py = Math.round(f.media.top + f.media.height * 0.25);
    const saveFull = process.env.OV_OFFLINE_SHOTS_DIR;
    // The assertion needs one raster row, not a nearly two-million-pixel PNG.
    // Preserve the full viewport artifact when explicitly requested.
    const capture = saveFull ? {} : { clip: { x: lx, y: py, width: rx - lx + 1, height: 1, scale: 1 } };
    const shot = await p.send('Page.captureScreenshot', { format: 'png', ...capture });
    const shotBuf = Buffer.from(shot.data, 'base64');
    if (saveFull) {
        fs.mkdirSync(saveFull, { recursive: true });
        fs.writeFileSync(path.join(saveFull, `after-${width}-${closed ? 'closed' : 'open'}.png`), shotBuf);
    }
    const raw = await sharp(shotBuf).raw().toBuffer({ resolveWithObject: true });
    const px = (x, y) => { const i = (y * raw.info.width + x) * raw.info.channels; return [raw.data[i], raw.data[i + 1], raw.data[i + 2]]; };
    const leftPx = saveFull ? px(lx, py) : px(0, 0);
    const rightPx = saveFull ? px(rx, py) : px(rx - lx, 0);
    const isBanner = ([r, g, b]) => b > 140 && g > 70 && r < 160;
    assert.ok(isBanner(leftPx) && isBanner(rightPx), `${label}: banner fills the box edge to edge with no letterbox (left ${leftPx}, right ${rightPx})`);

    // 3. Most watched is centred in the box and its two cards sit inside it.
    const screenMid = (f.screen.left + f.screen.right) / 2;
    const cycMid = (f.cyc.left + f.cyc.right) / 2;
    assert.ok(near(cycMid, screenMid, 2), `${label}: Most watched strip is centred in the box (${cycMid} vs ${screenMid})`);
    assert.ok(f.cyc.left >= f.screen.left - 1 && f.cyc.right <= f.screen.right + 1, `${label}: Most watched strip stays inside the box`);
    assert.strictEqual(f.cards.length, 2, `${label}: two Most watched cards`);
    assert.deepStrictEqual(f.cards.map((c) => c.label), ['#1 VOD', '#1 Clip'], `${label}: #1 VOD and #1 Clip`);
    assert.ok(f.cards.every((c) => c.rect.left >= f.screen.left - 1 && c.rect.right <= f.screen.right + 1), `${label}: cards stay inside the box`);

    // 4. No horizontal overflow on the page.
    assert.ok(f.doc.sw <= f.doc.cw + 1, `${label}: no horizontal overflow (${f.doc.sw} > ${f.doc.cw})`);
}

(async () => {
    const tmp = crawl.tempEnv('channel-offline-box');
    const browserTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-channel-offline-box-'));
    let browser = null;
    try {
        const seeded = await crawl.seed(tmp, SEED, { NODE_ENV: 'test' });
        assert.ok(seeded && seeded.matId && seeded.otherId, 'seeded offline Maticus and a live stream for the away bar');
        // The banner: a 4:3 picture (the upload's 1632 x 1216 shape), solid blue so a letterbox bar is unmistakable.
        const offlineDir = path.join(tmp.DATA_DIR, 'offline');
        fs.mkdirSync(offlineDir, { recursive: true });
        // A solid-colour fixture needs no image decoding/resizing round trip.
        // Give Chrome the same 4:3 sources at every srcset width.
        for (const w of [1600, 480, 828, 1280]) {
            const name = w === 1600 ? 'off-maticus.webp' : `off-maticus.w${w}.webp`;
            await sharp({ create: { width: w, height: w * 3 / 4, channels: 3, background: BANNER } })
                .webp().toFile(path.join(offlineDir, name));
        }

        // Chrome must connect to its DevTools socket before LIVE_DRILL's outbound guards are installed.
        browser = await h.launch({ tmpDir: browserTmp, args: localChromeArgs });
        const srv = await crawl.boot(tmp);

        // Fixture most-watched content (Media is unreachable in the drill): a VOD and a clip for /popular.
        const media = require('../server/media-client');
        const now = new Date().toISOString();
        const VOD = { id: 501, title: 'Maticus plays a long stream', duration_seconds: 3600, view_count: 1234, counts: { views: 1234 }, visibility: 'public', is_public: 1, created_at: now, ended_at: now, thumbnail_url: null };
        const CLIP = { id: 777, title: 'Best moment of the stream', duration_seconds: 42, view_count: 900, counts: { views: 900 }, visibility: 'public', is_public: 1, created_at: now, thumbnail_url: null };
        media.listVods = async () => ({ vods: [VOD], total: 1 });
        media.listClips = async () => ({ clips: [CLIP], total: 1 });
        const pop = await srv.request('GET', '/api/streams/channel/maticus/popular', { timeoutMs: 15000 });
        assert.strictEqual(pop.status, 200, pop.text.slice(0, 300));
        const popular = JSON.parse(pop.text);
        assert.ok(popular.ranges && popular.ranges.all && popular.ranges.all.vod && popular.ranges.all.clip, 'fixture popular ranges exist');
        const disc = await srv.request('GET', '/api/home/discover?channel=maticus', { timeoutMs: 15000 });
        assert.strictEqual(disc.status, 200, disc.text.slice(0, 300));
        assert.ok((JSON.parse(disc.text).live || []).length > 0, 'fixture discover has a live stream for the away bar');

        for (const [width, height, states] of [[1900, 1000, [false, true]], [1280, 900, [false, true]], [390, 844, [false]]]) {
            const context = await browser.newContext();
            const p = await h.openPage(browser, context, { width, height });
            await gotoReady(p, srv.base + '/@maticus', { timeout: 20000 });
            for (const closed of states) {
                if (closed) {
                    await p.evaluate('toggleChannelChat(true)');
                    await h.eventually(async () => {
                        const s = await p.evaluate(`(() => ({ display: getComputedStyle(document.getElementById('offline-global-chat')).display, width: document.getElementById('ch-offline-screen').getBoundingClientRect().width }))()`);
                        assert.strictEqual(s.display, 'none', 'the chat sidebar closed');
                    }, { timeout: 4000 });
                    await afterPaint(p, ['#offline-global-chat', '#ch-offline-area .stream-main', '#ch-offline-screen']);
                }
                await verify(p, width, closed);
            }
            assert.deepStrictEqual(p.state.errors.filter((e) => e.source === 'exception'), [], `${width}: no uncaught page exceptions`);
            await p.close();
            await context.dispose();
        }
        console.log('channel-offline-box-chrome: 1900/1280 open & closed and 390: box spans the column like the away bar, banner covers without letterbox, Most watched centred, no horizontal overflow');
    } finally {
        if (browser) await browser.close().catch(() => {});
        try { fs.rmSync(browserTmp, { recursive: true, force: true }); } catch { /* */ }
        tmp.cleanup();
    }
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
