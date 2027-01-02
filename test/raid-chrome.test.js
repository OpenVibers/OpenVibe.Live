'use strict';
// Raid in Chrome (public/js/raid.js, public/css/features/raid.css) at 390 and 1280 px, dark and light: the streamer's
// sheet (who is live, search, a name that blocked you, start, stop) and the viewers' bar (Stay here, a stopped raid, a
// target that ended, another raid id, the move, no second move within a minute, reduced motion). The server is faked in
// the page; the real script and stylesheet run.
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const os = require('os');
const http = require('http');
const h = require('openvibe-shared/browser-harness');
const { gotoReady } = require('./helpers/chrome-ready');
if (process.env.OV_SKIP_BROWSER === '1' || !h.findChrome()) { console.log('raid-chrome: skipped (no Chrome)'); process.exit(0); }
const root = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');

const page = (theme) => `<!doctype html><html data-theme="${theme}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<link rel="stylesheet" href="/raid.css"><style>
:root { --bg-primary: ${theme === 'light' ? '#f6f7fa' : '#10131d'}; --bg-card: ${theme === 'light' ? '#fff' : '#181d2b'}; --bg-secondary: ${theme === 'light' ? '#f0f2f6' : '#202637'};
  --bg-tertiary: ${theme === 'light' ? '#dfe3ea' : '#2a3245'}; --bg-input: var(--bg-secondary); --text-primary: ${theme === 'light' ? '#182033' : '#edf0f6'};
  --text-secondary: ${theme === 'light' ? '#4d566b' : '#b2bdd1'}; --border: ${theme === 'light' ? '#cbd2df' : '#394253'}; --accent: #0282bd; --on-accent: #fff; --navbar-h: 56px; color-scheme: ${theme}; }
body { margin: 0; background: var(--bg-primary); color: var(--text-primary); font: 16px system-ui; } .video { aspect-ratio: 16/9; background: #203753; }
</style></head><body><div class="video"></div><div class="raid-in" id="gl-raid-in" role="status" aria-live="polite" hidden></div><script>
let currentChannelUsername = 'alex';
const state = { raid: null, after: 'go', calls: [], incoming: [] };
window.navigated = [];
window.navigate = (u) => navigated.push(u);
const bea = { username: 'bea', display_name: 'Bea' };
window.api = async (p, opts = {}) => {
    const m = opts.method || 'GET';
    state.calls.push(m + ' ' + p);
    if (p === '/raid/incoming') { if (state.incomingSlow) await new Promise((r) => setTimeout(r, state.incomingSlow)); return { incoming: state.incoming }; }
    if (p === '/raid/targets') return { live: [
        { username: 'cam', display_name: 'Cam', title: 'Painting a very long mural of the whole harbour at night', started_at: new Date(Date.now() - 95 * 60000).toISOString(), viewers: 90, followed: true, avatar_url: null },
        { username: 'nope', display_name: 'Nope', title: 'Quiet coding', started_at: new Date(Date.now() - 5 * 60000).toISOString(), viewers: 3, followed: false, avatar_url: null },
        { username: 'bea', display_name: 'Bea', title: 'Speedruns', started_at: new Date(Date.now() - 30 * 60000).toISOString(), viewers: 40, followed: false, avatar_url: null }] };
    if (m === 'POST') {
        if (opts.body.to === 'nope') throw { status: 403, message: 'Nope does not take raids from you.' };
        state.raid = { id: 'raid_sheet', state: 'counting', to: bea, goAt: Date.now() + 30000 };
    }
    if (m === 'DELETE' && state.raid) state.raid.state = 'stopped';
    const r = state.raid;
    if (r && r.state === 'counting' && Date.now() >= r.goAt) { r.state = state.after; if (state.otherId) r.id = state.otherId; }
    return { raid: r && { ...r, left_ms: Math.max(0, r.goAt - Date.now()) } };
};
window.countRaid = (id, ms, after, otherId) => { state.raid = { id, state: 'counting', to: bea, goAt: Date.now() + ms }; state.after = after; state.otherId = otherId; };
</script><script src="/raid.js"></script></body></html>`;
const server = http.createServer((req, res) => {
    res.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data:");
    if (req.url === '/raid.css') { res.setHeader('Content-Type', 'text/css'); return res.end(read('public/css/features/raid.css')); }
    if (req.url === '/raid.js') { res.setHeader('Content-Type', 'application/javascript'); return res.end(read('public/js/raid.js')); }
    res.setHeader('Content-Type', 'text/html');
    return res.end(page(req.url.includes('light') ? 'light' : 'dark'));
});
const js = (p, expr) => p.evaluate(`(async()=>{${expr}})()`);
const sheetFacts = (p) => js(p, `const b=document.querySelector('.raid-sheet');if(!b)return null;const r=b.getBoundingClientRect();const small=[...b.querySelectorAll('button:not([hidden]),input')].filter(n=>n.getClientRects().length&&n.getBoundingClientRect().height<44).map(n=>n.className);
    return {names:[...b.querySelectorAll('.raid-pick b')].map(n=>n.textContent),meta:[...b.querySelectorAll('.raid-meta')].map(n=>n.textContent),say:b.querySelector('.raid-say').textContent,note:b.querySelector('.raid-note').textContent,
    goOff:b.querySelector('.raid-go').disabled,goHidden:b.querySelector('.raid-go').hidden,stopHidden:b.querySelector('.raid-stop').hidden,small,inside:r.left>=0&&r.right<=innerWidth+0.5&&r.bottom<=innerHeight+0.5,scroll:document.documentElement.scrollWidth,
    bg:getComputedStyle(b).backgroundColor,calls:state.calls.slice()}`);
const click = (p, sel, text) => js(p, `const n=[...document.querySelectorAll(${JSON.stringify(sel)})].find(x=>!${JSON.stringify(text || '')}||x.textContent.includes(${JSON.stringify(text || '')}));if(!n)throw Error('no ${sel}');n.click();`);
const barFacts = (p) => js(p, `const b=[...document.querySelectorAll('.raid-bar')].pop();if(!b)return null;const r=b.getBoundingClientRect(),s=b.querySelector('.raid-stay');
    return {text:b.textContent,stay:!!s,stayH:s?s.getBoundingClientRect().height:0,inside:r.left>=0&&r.right<=innerWidth+0.5,scroll:document.documentElement.scrollWidth,role:b.getAttribute('role'),
    line:getComputedStyle(b.querySelector('.raid-bar-line i')).transitionDuration,navigated:navigated.slice()}`);
const until = (p, fn, test, timeout = 8000) => h.eventually(async () => { const f = await fn(p); assert.ok(test(f), JSON.stringify(f)); return f; }, { timeout, every: 100 });

(async () => {
    await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-raid-'));
    const browser = await h.launch({ tmpDir: tmp, args: ['--no-proxy-server', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1, EXCLUDE localhost'] });
    try {
        for (const width of [390, 1280]) for (const theme of ['dark', 'light']) {
            const at = `${width}/${theme}`;
            const context = await browser.newContext();
            const p = await h.openPage(browser, context, { width, height: width === 390 ? 844 : 900 });
            await gotoReady(p, `http://127.0.0.1:${server.address().port}/?${theme}`, { mounted: '.video' });

            // ── The sheet: who is live, followed first, how long; a search; plain words about the platforms ──
            await js(p, 'openRaidSheet(77)');
            let s = await until(p, sheetFacts, (f) => f && f.names.length === 3);
            assert.deepEqual(s.names, ['Cam', 'Nope', 'Bea'], at);
            assert.match(s.meta[0], /^You follow · 90 watching · live 1 h 35 min$/);
            assert.match(s.note, /OpenVibe comes along.*Twitch, Kick and YouTube stay there/);
            assert.ok(s.goOff && s.inside && s.scroll <= width && !s.small.length, `${at} sheet fits, 44 px targets: ${JSON.stringify(s)}`);
            assert.equal(s.bg, theme === 'light' ? 'rgb(255, 255, 255)' : 'rgb(24, 29, 43)', 'theme tokens');
            await js(p, `const i=document.querySelector('.raid-search');i.value='spe';i.dispatchEvent(new Event('input'))`);
            s = await sheetFacts(p);
            assert.deepEqual(s.names, ['Bea'], 'search by title');
            await js(p, `const i=document.querySelector('.raid-search');i.value='';i.dispatchEvent(new Event('input'))`);

            // ── Blocked: the server's words, and nothing starts ──
            await click(p, '.raid-pick', 'Nope');
            await click(p, '.raid-go');
            s = await until(p, sheetFacts, (f) => /does not take raids/.test(f.say));
            assert.equal(s.say, 'Nope does not take raids from you.');
            assert.ok(!s.goOff && !s.goHidden && s.stopHidden, 'still choosing');

            // ── Start, then stop during the countdown ──
            await click(p, '.raid-pick', 'Bea');
            await click(p, '.raid-go');
            s = await until(p, sheetFacts, (f) => /^Going to Bea in (30|29) s/.test(f.say));
            assert.ok(s.goHidden && !s.stopHidden && !s.small.length, `${at} counting: ${JSON.stringify(s)}`);
            await click(p, '.raid-stop');
            s = await until(p, sheetFacts, (f) => f.say === 'Raid stopped. Nobody moves.');
            assert.ok(s.stopHidden && s.calls.includes('DELETE /raid/stream/77'));
            await js(p, `document.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true}));document.querySelector('.raid-search').dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true}))`);
            assert.equal(await sheetFacts(p), null, 'Escape closes the sheet');

            // ── The bar: Stay here ──
            await js(p, `countRaid('raid_s', 1500, 'go');raidWatch(77)`);
            let b = await until(p, barFacts, (f) => f && f.stay);
            assert.match(b.text, /Raid: everybody goes to Bea in [12] s/);
            assert.ok(b.inside && b.scroll <= width && b.stayH >= 44 && b.role === 'status', `${at} bar: ${JSON.stringify(b)}`);
            assert.equal(b.line, '1s');
            await click(p, '.raid-stay');
            b = await barFacts(p);
            assert.equal(b.text, 'You stay here.');
            await new Promise((r) => setTimeout(r, 1800));
            assert.deepEqual((await barFacts(p) || { navigated: [] }).navigated, [], 'Stay here: nobody moves');

            // ── Stopped, gone, another raid id: nobody moves ──
            for (const [id, after, words, other] of [['raid_x', 'stopped', 'The raid was stopped. You stay here.'], ['raid_g', 'gone', 'Bea has ended. Nobody moves.'], ['raid_a', 'go', 'The raid was stopped. You stay here.', 'raid_b']]) {
                await js(p, `countRaid(${JSON.stringify(id)}, 1200, ${JSON.stringify(after)}, ${JSON.stringify(other || null)});raidWatch(77)`);
                b = await until(p, barFacts, (f) => f && !f.stay);
                assert.equal(b.text, words, `${at} ${after}`);
                assert.deepEqual(b.navigated, [], `${after}: nobody moves`);
            }

            // ── The move, then no second move within a minute; reduced motion ──
            await js(p, `countRaid('raid_go', 1200, 'go');raidWatch(77)`);
            b = await until(p, barFacts, (f) => f && f.navigated.length === 1);
            assert.deepEqual(b.navigated, ['/@bea']);
            await p.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });
            await js(p, `countRaid('raid_go2', 1200, 'go');raidWatch(77)`);
            b = await until(p, barFacts, (f) => f && f.stay);
            assert.equal(b.line, '0s', 'reduced motion: the line does not glide');
            b = await until(p, barFacts, (f) => f && !f.stay);
            assert.equal(b.text, 'The raid went to Bea.');
            assert.deepEqual(b.navigated, ['/@bea'], 'nobody is moved twice in 60 s');
            // ── The target's notice in Go live: who comes, with how many; a late answer never wins ──
            const inFacts = () => js(p, `const b=document.getElementById('gl-raid-in');const r=b.getBoundingClientRect();return {hidden:b.hidden,shown:b.getClientRects().length>0,text:b.textContent,inside:r.left>=0&&r.right<=innerWidth+0.5,scroll:document.documentElement.scrollWidth,border:getComputedStyle(b).borderTopColor}`);
            await js(p, `state.incoming=[{id:'raid_in',state:'counting',from:{username:'alexandra',display_name:'Alexandra With A Very Long Display Name Indeed'},viewers:12,left_ms:20000}];await raidIncoming()`);
            let n = await inFacts();
            assert.equal(n.text, 'Alexandra With A Very Long Display Name Indeed is coming with 12 people.');
            assert.ok(!n.hidden && n.shown && n.inside && n.scroll <= width, `${at} notice fits: ${JSON.stringify(n)}`);
            assert.equal(n.border, 'rgb(2, 130, 189)', 'theme tokens');
            await js(p, `state.incoming=[{id:'raid_in',state:'go',from:{username:'sam',display_name:'Sam'},viewers:1,left_ms:0}];await raidIncoming()`);
            assert.equal((await inFacts()).text, 'Sam came with 1 person. Say hello!');
            await js(p, `state.incomingSlow=300;const late=raidIncoming();state.incomingSlow=0;state.incoming=[];await raidIncoming();state.incoming=[{id:'old',state:'counting',from:{display_name:'Old'},viewers:2}];await late`);
            n = await inFacts();
            assert.ok(n.hidden && !n.shown && n.text === '', `${at} nothing comes: hidden, and the slower older answer is not drawn: ${JSON.stringify(n)}`);
            console.log(`raid-chrome ${at}: sheet, blocked, stop, Stay here, stopped, gone, other id, move, no second move, reduced motion, the target's notice passed`);
            await context.dispose();
        }
    } finally { await browser.close(); server.close(); fs.rmSync(tmp, { recursive: true, force: true }); }
})().catch((e) => { console.error(e); process.exit(1); });
