'use strict';
/**
 * The home's first screen with nobody live (the owner, 12-27: "Right now 0 LIVE 0 WATCHING 100 CHATTED" was the first
 * thing under the buttons). "Right now" then tells what there is instead: the last stream that ended (name, title, how
 * long ago, Watch), how many chatted today and the next scheduled stream; with somebody live it is the live numbers as
 * before. The two states are as tall as each other, and the panel turns in place when somebody goes live.
 *
 *   node test/home-quiet-now.test.js
 */
const assert = require('node:assert/strict');
const h = require('openvibe-shared/browser-harness');
const crawl = require('./security-crawl');

const sqlTime = (ms) => new Date(ms).toISOString().replace('T', ' ').slice(0, 19);

// The "Right now" panel as a reader sees it: which layer shows, its words, its size and its Watch target.
const readNow = `(() => {
    const now = document.querySelector('#hero-stats .hsd-now');
    if (!now) return null;
    const vis = (el) => !!el && getComputedStyle(el).visibility === 'visible' && el.getBoundingClientRect().height > 0;
    const quiet = now.querySelector('.hsd-quiet'), row = now.querySelector('.hsd-now-row'), watch = now.querySelector('.hsd-q-last');
    return {
        browser: !!document.getElementById('hero-stat-more'),
        quiet: now.hasAttribute('data-quiet'), quietShown: vis(quiet), rowShown: vis(row),
        rowInert: !!row && row.inert, quietInert: !!quiet && quiet.inert,
        text: quiet ? quiet.innerText.replace(/\\s+/g, ' ').trim() : '',
        height: Math.round(now.getBoundingClientRect().height),
        watch: watch ? Math.round(watch.getBoundingClientRect().height) : 0,
        wide: document.documentElement.scrollWidth > innerWidth,
    };
})()`;

async function run() {
    const temp = crawl.tempEnv('home-quiet-now');
    const browser = process.env.OV_SKIP_BROWSER === '1' || !h.findChrome() ? null
        : await h.launch({ args: ['--no-proxy-server', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1'] });
    try {
        const keys = crawl.networkKeys(temp);
        const server = await crawl.boot(temp, keys.env);
        const db = require('../server/db/database');
        const quietNow = require('../server/home/quiet-now');
        const pages = require('../server/seo/pages');
        const chat = require('../server/chat/chat-client');
        const reads = require('../server/chat/chat-reads');
        chat.available = () => true;
        let chatAnswer = async () => ({ messages: 40, chatters: 12 });
        chat.readStats = (...a) => chatAnswer(...a);
        const fresh = () => { quietNow._reset(); reads._reset(); pages._clearCache(); };
        const json = async (p) => { const r = await server.request('GET', p, { timeoutMs: 15000 }); assert.equal(r.status, 200, p); return JSON.parse(r.text); };
        const home = async () => {
            const r = await server.request('GET', '/', { timeoutMs: 15000 });
            assert.equal(r.status, 200);
            const m = r.text.match(/<section class="hsd-now"[^]*?<\/section>/);
            assert.ok(m, 'the home draws "Right now"');
            return m[0];
        };

        const user = async (username, display, extra = '') => (await db.run(`INSERT INTO users (username, display_name, password_hash${extra ? ', ' + extra.split('=')[0] : ''}) VALUES (?, ?, 'x'${extra ? ', ' + extra.split('=')[1] : ''}) RETURNING id`, [username, display])).lastInsertRowid;
        const ended = async (uid, title, agoMs, extra = {}) => {
            const cols = ['user_id', 'title', 'is_live', 'started_at', 'ended_at', ...Object.keys(extra)];
            const vals = [uid, title, 0, sqlTime(Date.now() - agoMs - 3600_000), sqlTime(Date.now() - agoMs), ...Object.values(extra)];
            return (await db.run(`INSERT INTO streams (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')}) RETURNING id`, vals)).lastInsertRowid;
        };
        const pal = await user('quietpal', 'Quiet Pal');
        const palStream = await ended(pal, 'Soldering a radio', 2 * 3600_000);
        // Newer streams the front page does not name: a test account's, a kept-unlisted one, an 18+ one (its flag, its
        // channel's, its label), a banned account's and a deleted account's.
        await ended(await user('testacct', 'Test', 'is_test=1'), 'Test stream', 60_000);
        await ended(pal, 'Unlisted one', 50_000, { kept_unlisted: true });
        await ended(pal, 'Flagged', 40_000, { is_nsfw: 1 });
        await ended(pal, 'Labelled', 30_000, { content_labels: JSON.stringify({ labels: ['18+'], suggested: [] }) });
        const forced = await user('forcedch', 'Forced');
        await db.run('INSERT INTO channels (user_id, force_nsfw) VALUES (?, 1)', [forced]);
        await ended(forced, 'Forced channel', 20_000);
        await ended(await user('bannedacct', 'Banned', 'is_banned=1'), 'Banned', 10_000);
        await ended(await user('goneacct', 'Gone', 'deleted_at=now()'), 'Gone', 5_000);
        // The next public schedule; a private one sooner is nobody's business.
        const ulid = (c) => 'scd_' + c.repeat(26);
        await db.run(`INSERT INTO agent_stream_schedules (id, user_id, title, task, visibility, starts_at) VALUES (?, ?, 'Secret build', '{}', 'private', ?)`, [ulid('A'), pal, new Date(Date.now() + 3600_000).toISOString()]);
        await db.run(`INSERT INTO agent_stream_schedules (id, user_id, title, task, visibility, starts_at) VALUES (?, ?, 'Telescope night', '{}', 'public', ?)`, [ulid('B'), pal, new Date(Date.now() + 3 * 3600_000 - 60_000).toISOString()]);

        // ── nobody live: every home answer carries what there is instead ──
        fresh();
        const live = await json('/api/home/stats-live?chat=fresh');
        assert.equal(live.quiet.live, 0, 'a counted zero');
        assert.deepEqual([live.quiet.last.username, live.quiet.last.title, live.quiet.last.when.text], ['quietpal', 'Soldering a radio', '2 h ago'],
            'the last stream that ended and the front page may show, with how long ago');
        assert.equal(live.quiet.chatted, 12, 'how many chatted today, in Chat\'s words');
        assert.deepEqual([live.quiet.next.title, live.quiet.next.when.text], ['Telescope night', 'in 3 h'], 'the next public scheduled stream');
        assert.deepEqual((await json('/api/home/hero?chat=fresh')).stats.quiet, live.quiet, 'the hero answer says the same');
        const quiet = await home();
        assert.match(quiet, /<section class="hsd-now" aria-label="Right now" data-quiet>/, 'the server draws the quiet state');
        assert.match(quiet, /<div class="hsd-now-row" aria-hidden="true" inert>/, 'the zeros are not the headline: kept out of sight and reach');
        assert.match(quiet, /<p class="hsd-q-lead">Nobody is live · <b>12<\/b> chatted today<\/p>/);
        assert.match(quiet, /<a class="hsd-q-last" href="\/@quietpal"><span class="hsd-q-who"><span class="hsd-q-em">Quiet Pal<\/span><span class="hsd-q-title">Soldering a radio<\/span><\/span><small class="hsd-q-when">Ended <time datetime="[^"]+" data-ovk-ago>2 h ago<\/time><\/small><span class="hsd-q-watch">[^]*Watch<\/span><\/a>/);
        assert.match(quiet, /<a class="hsd-q-next" href="\/@quietpal\/agents">[^]*Next: <span class="hsd-q-em">Telescope night<\/span> · Quiet Pal · <time[^>]*>in 3 h<\/time>/);
        assert.doesNotMatch(quiet, /Secret build|Unlisted one|Flagged|Labelled|Forced channel|Test stream|Banned|Gone/, 'only what the front page may name');

        // ── Chat not answering is no number, never a zero; the rest still tells ──
        chatAnswer = async () => { throw new Error('chat down'); };
        fresh();
        const noChat = await home();
        assert.match(noChat, /<p class="hsd-q-lead">Nobody is live<\/p>/, 'no chat count when Chat did not answer');
        assert.match(noChat, /Soldering a radio/);
        chatAnswer = async () => ({ messages: 0, chatters: 0 });
        fresh();
        assert.match(await home(), /<p class="hsd-q-lead">Nobody is live<\/p>/, 'a quiet day is not a headline zero either');
        chatAnswer = async () => ({ messages: 40, chatters: 12 });

        // ── chat-outage-after-good: Chat answered once, then fails. The quiet board shows no number (never the older
        //    12 again as today's) and keeps nothing, so the next answer asks again; other readers keep their last good ──
        {
            const T = Date.now();
            fresh();
            assert.equal((await quietNow.current(T)).chatted, 12, 'a good read first');
            chatAnswer = async () => { throw new Error('chat down'); };
            quietNow._reset();
            reads._age(reads.CACHE_TTL_MS + 1000);   // both snapshots past their time: the next read asks Chat
            assert.equal((await quietNow.current(T)).chatted, null, 'Chat failing now is no number, not its older 12');
            let asked = 0;
            const confirmed = reads.confirmedWindowStats;
            reads.confirmedWindowStats = (...a) => { asked++; return confirmed(...a); };
            try {
                assert.equal((await quietNow.current(T)).chatted, null, 'still no number');
                assert.equal(asked, 1, 'the failed read was not kept: the next answer asked again');
            } finally { reads.confirmedWindowStats = confirmed; }
            assert.equal((await reads.knownWindowStats({ since: T - 86_400_000 })).chatters, 12, 'other readers keep Chat\'s last good answer');
            pages._clearCache();
            assert.match(await home(), /<p class="hsd-q-lead">Nobody is live<\/p>/, 'the first paint shows no stale count either');
            chatAnswer = async () => ({ messages: 40, chatters: 12 });
        }

        // ── the live count failing is not "nobody live": the live numbers stay, and the next answer reads again ──
        const realGet = db.get;
        let calls = 0;
        db.get = async (sql, ...a) => { if (/COUNT\(\*\) AS n FROM streams s WHERE s\.is_live = 1/.test(sql)) { calls++; throw new Error('db stalled'); } return realGet.call(db, sql, ...a); };
        try {
            fresh();
            assert.equal((await quietNow.current()).live, null);
            assert.match(await home(), /<section class="hsd-now" aria-label="Right now"><h3>/, 'unknown is the live state, as before');
            await quietNow.current();
            assert.ok(calls >= 3, 'a failed read is not kept');
        } finally { db.get = realGet; }

        // ── somebody live: the live numbers as before, the quiet layer kept out of sight, the same box ──
        const setLive = async (on) => { await db.run('UPDATE streams SET is_live = ?, ended_at = ? WHERE id = ?', [on ? 1 : 0, on ? null : sqlTime(Date.now() - 2 * 3600_000), palStream]); fresh(); };
        await setLive(true);
        const busy = await home();
        assert.match(busy, /<section class="hsd-now" aria-label="Right now"><h3>[^]*<div class="hsd-now-stack"><div class="hsd-now-row">/, 'live: the numbers show');
        assert.match(busy, /<div class="hsd-quiet" aria-hidden="true" inert>/, 'the quiet layer is kept for the height, out of sight');
        assert.equal((await json('/api/home/stats-live?chat=fresh')).quiet.live, 1);

        // ── an answer from before this change (no quiet) draws the live numbers alone, as before ──
        const shared = require('../public/js/home-hero-copy').now;
        assert.equal(shared.section('ROW', 'SPARK', null), '<section class="hsd-now" aria-label="Right now"><h3><span class="hsd-pulse" aria-hidden="true"></span>Right now</h3><div class="hsd-now-row">ROW</div>SPARK</section>');
        assert.match(shared.section('ROW', '', { live: 0, chatted: null, last: null, next: null }), /href="\/broadcast"[^]*Go live/, 'nothing to tell: a way to go live, not zeros');

        // ── legacy-to-fresh-poll: a board drawn without the quiet layer (the first answer had no facts) turns quiet on
        //    the first poll that has them; an answer without facts (null) shows the live numbers, never an older quiet ──
        {
            const { parseHTML } = require('linkedom');
            const facts = { live: 0, chatted: 5, last: { username: 'quietpal', display_name: 'Quiet Pal', title: 'Soldering a radio', when: { iso: new Date().toISOString(), text: '2 h ago', ago: true } }, next: null };
            const { document } = parseHTML(`<!doctype html><html><body><div id="hero-stats">${shared.section('<b>0</b>', '<i class="spark"></i>', null)}</div></body></html>`);
            const el = document.querySelector('.hsd-now');
            assert.equal(shared.apply(el, null), true, 'no facts on a board without the layer: nothing to change');
            assert.equal(el.querySelector('.hsd-now-stack'), null);
            assert.equal(shared.apply(el, facts), true, 'the first fresh facts are applied');
            const stack = el.querySelector('.hsd-now-stack');
            assert.ok(stack, 'the stack is built');
            assert.ok(el.hasAttribute('data-quiet'), 'quiet now');
            assert.equal(stack.querySelector('.hsd-now-row').innerHTML, '<b>0</b>', 'the live numbers moved into it, as drawn');
            assert.ok(stack.querySelector('.hsd-now-row').hasAttribute('inert'), 'the zeros out of reach');
            assert.match(stack.querySelector('.hsd-quiet').outerHTML, /^<div class="hsd-quiet"><p class="hsd-q-lead">Nobody is live · <b>5<\/b> chatted today<\/p><a class="hsd-q-last" href="\/@quietpal">/);
            assert.equal(el.lastElementChild.className, 'spark', 'the viewers line stays after the panel');
            assert.equal(shared.apply(el, null), true, 'explicit unavailable is applied too');
            assert.ok(!el.hasAttribute('data-quiet'), 'unavailable is not "nobody live"');
            assert.ok(!stack.querySelector('.hsd-now-row').hasAttribute('inert') && !stack.querySelector('.hsd-now-row').hasAttribute('aria-hidden'), 'the live numbers show');
            assert.ok(stack.querySelector('.hsd-quiet').hasAttribute('inert'), 'the old quiet layer kept out of sight, for the height');
            assert.equal(shared.apply(el, facts), true);
            assert.ok(el.hasAttribute('data-quiet') && !stack.querySelector('.hsd-quiet').hasAttribute('inert'), 'the next facts draw it again');
            assert.equal(el.querySelectorAll('.hsd-now-stack').length, 1, 'one stack');
        }

        // ── styled from the first paint: the home's blocking subset of home.css carries the panel's rules ──
        const core = require('../server/web/critical-css').subset('/css/features/home.core.css');
        const coreCss = typeof core === 'string' ? core : (core && (core.css || core.body || core.text)) || '';
        for (const rule of ['#hero-stats .hsd-now-stack > [inert] { visibility: hidden; }', '#hero-stats .hsd-quiet {', '#hero-stats .hsd-q-last {', '#hero-stats .hsd-q-watch {',
            '@media (pointer: coarse) { #hero-stats .hsd-quiet { --hsd-q-next: 44px; } }']) {
            assert.ok(coreCss.replace(/\s+/g, ' ').includes(rule.replace(/\s+/g, ' ')), `first paint: ${rule}`);
        }

        let browserNote = '';
        if (browser) {
            await setLive(false);
            for (const [width, theme] of [[390, 'paper'], [1280, 'vibe']]) {
                const context = await browser.newContext();
                const page = await h.openPage(browser, context, { width, height: 844 });
                try {
                    await page.send('Page.addScriptToEvaluateOnNewDocument', { source: `try { localStorage.setItem('ov_theme', JSON.stringify({ id: '${theme}' })); } catch {}` });
                    await page.goto(server.base + '/');
                    await page.settle({ quietMs: 800, maxMs: 15000 });
                    const q = await h.eventually(async () => { const b = await page.evaluate(readNow); assert.ok(b && b.browser && b.quiet, `${width}px: the browser board, quiet`); return b; }, { timeout: 12000 });
                    assert.ok(q.quietShown && !q.rowShown && q.rowInert, `${width}px: the quiet panel shows, the zeros do not`);
                    assert.match(q.text, /^Nobody is live · 12 chatted today Quiet Pal Soldering a radio Ended 2 h ago Watch Next: Telescope night · Quiet Pal · in 3 h$/, `${width}px: ${q.text}`);
                    assert.ok(q.watch >= 44, `${width}px: Watch is a 44 px target (${q.watch})`);
                    assert.equal(q.wide, false, `${width}px: no sideways scroll`);
                    // Somebody goes live: the page's own poll turns the panel, with no reload and no change of height.
                    await setLive(true);
                    const l = await h.eventually(async () => { const b = await page.evaluate(readNow); assert.ok(b && !b.quiet, `${width}px: turned live`); return b; }, { timeout: 30000, every: 500 });
                    assert.ok(l.rowShown && !l.quietShown && l.quietInert && !l.rowInert, `${width}px: live, the numbers show as before`);
                    assert.ok(Math.abs(l.height - q.height) <= 1, `${width}px: the same height live and quiet (${q.height} then ${l.height})`);
                    await setLive(false);
                    const back = await h.eventually(async () => { const b = await page.evaluate(readNow); assert.ok(b && b.quiet, `${width}px: quiet again`); return b; }, { timeout: 30000, every: 500 });
                    assert.ok(Math.abs(back.height - q.height) <= 1, `${width}px: still the same height (${back.height})`);
                    // legacy-to-fresh-poll in the page: the board as drawn from an answer without facts turns quiet on the
                    // page's own next poll; then an answer whose facts are unavailable (null) turns it to the live numbers.
                    assert.equal(await page.evaluate(`(() => { const n = document.querySelector('#hero-stats .hsd-now'), st = n.querySelector('.hsd-now-stack'), row = st.querySelector('.hsd-now-row');
                        st.before(row); st.remove(); row.removeAttribute('inert'); row.removeAttribute('aria-hidden'); n.removeAttribute('data-quiet'); return !n.querySelector('.hsd-quiet'); })()`), true);
                    const turned = await h.eventually(async () => { const b = await page.evaluate(readNow); assert.ok(b && b.quiet && b.quietShown && !b.rowShown, `${width}px: legacy board turned quiet`); return b; }, { timeout: 30000, every: 500 });
                    assert.ok(Math.abs(turned.height - q.height) <= 1, `${width}px: the built stack is the same height (${turned.height})`);
                    const realCurrent = quietNow.current;
                    quietNow.current = async () => null;
                    try {
                        const gone = await h.eventually(async () => { const b = await page.evaluate(readNow); assert.ok(b && !b.quiet && b.rowShown && !b.quietShown && b.quietInert, `${width}px: unavailable shows the live numbers`); return b; }, { timeout: 30000, every: 500 });
                        assert.ok(Math.abs(gone.height - q.height) <= 1, `${width}px: still the same height (${gone.height})`);
                    } finally { quietNow.current = realCurrent; }
                    browserNote += ` ${width}px ${q.height}px;`;
                } finally {
                    await page.close().catch(() => {});
                    await context.dispose?.().catch(() => {});
                }
            }
        }
        console.log(`home-quiet-now: nobody live tells the last stream, the day's chat and what is next; unknown stays live; both states one height${browserNote ? ' (' + browserNote.trim() + ')' : ' (no browser here)'}`);
    } finally {
        await browser?.close().catch(() => {});
        temp.cleanup();
    }
}

run().then(() => process.exit(0), (error) => { console.error(error); process.exit(1); });
