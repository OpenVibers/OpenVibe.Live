'use strict';
// The chat settings' "Your voice" row (public/js/chat.js _voiceRow), in Chrome on the real popout page over a fake
// Live, Chat and Inventory: signed out it asks for an account with a sign-in; signed in it names the voice, Change
// opens the library's picker in place (a popover at 1080 px, a sheet at 390 px) with a voice picked for your name,
// yours and the free ones, search narrows it, a pick is saved through PUT /api/cosmetics/voice and says so in one line
// while the settings stay open, and the play button asks Chat for that voice's sample. Chat without free voices, or
// Inventory answering 404 to a pick: the voice and a link to the inventory instead of the picker. No sideways scroll.
//   OV_SHOTS=<folder> also writes the pictures.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const h = require('openvibe-shared/browser-harness');

if (process.env.OV_SKIP_BROWSER === '1' || !h.findChrome()) {
    console.log('chat-your-voice-chrome: skipped (no Chrome)');
    process.exit(0);
}
const root = path.join(__dirname, '..', 'public');
const shared = path.dirname(require.resolve('openvibe-shared/package.json'));
const TYPES = { '.js': 'text/javascript', '.css': 'text/css', '.html': 'text/html', '.json': 'application/json', '.svg': 'image/svg+xml' };
const VOICES = [
    { id: 'gary', name: 'Gary', free: true, kind: 'espeak', sounds: 'Plain and clear', available: true },
    { id: 'brenda', name: 'Brenda', free: true, kind: 'espeak', sounds: 'Friendly and bright', available: true },
    { id: 'karen', name: 'Karen', free: false, kind: 'espeak', sounds: 'Wants the manager', available: true },
    { id: 'gc_studio_f', name: 'Studio Female', free: false, kind: 'cloud', sounds: 'Smooth studio voice', available: true },
];
// One second of silence, so the sample is a real sound.
const WAV = (() => { const n = 8000, b = Buffer.alloc(44 + n); b.write('RIFF', 0); b.writeUInt32LE(36 + n, 4); b.write('WAVEfmt ', 8); b.writeUInt32LE(16, 16); b.writeUInt16LE(1, 20); b.writeUInt16LE(1, 22); b.writeUInt32LE(8000, 24); b.writeUInt32LE(8000, 28); b.writeUInt16LE(1, 32); b.writeUInt16LE(8, 34); b.write('data', 36); b.writeUInt32LE(n, 40); b.fill(128, 44); return b; })();
const S = { chat: 'ready', inventory: true, equipped: null, puts: [], samples: [] };
const json = (res, status, body) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://x');
    const p = decodeURIComponent(url.pathname);
    const signedIn = /^Bearer \S+/.test(String(req.headers.authorization || ''));
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
        if (p === '/api/auth/me') return signedIn ? json(res, 200, { user: { id: 80, username: 'vee', display_name: 'Vee', role: 'user' } }) : json(res, 401, { error: 'no' });
        if (p === '/api/cosmetics/inventory') return signedIn ? json(res, 200, { categories: { voice: [{ itemId: 'karen', name: 'Karen', desc: 'Manager-seeking' }] }, equipped: S.equipped ? { voice: S.equipped } : {} }) : json(res, 401, {});
        if (p === '/api/tts/voices') {
            if (S.chat === 'missing') return json(res, 404, { error: 'not here' });
            return json(res, 200, { voices: S.chat === 'old' ? VOICES.map(({ free, kind, sounds, ...v }) => v) : VOICES });
        }
        const sample = p.match(/^\/api\/tts\/voices\/([a-z0-9_]+)\/sample$/);
        if (sample) { S.samples.push(sample[1]); res.writeHead(200, { 'content-type': 'audio/wav' }); return res.end(WAV); }
        if (p === '/api/cosmetics/voice' && req.method === 'PUT') {
            const body = JSON.parse(raw || '{}');
            S.puts.push({ auth: signedIn, body });
            if (!S.inventory) return json(res, 404, { error: 'Voices cannot be picked here yet', inventory: 'https://openvibe.my/inventory' });
            S.equipped = body.voice;
            return json(res, 200, { success: true, slot: 'voice', voice: body.voice });
        }
        const file = p.startsWith('/popout/') ? path.join(root, 'popout-chat.html') : p.startsWith('/shared/') ? path.join(shared, p.slice(8)) : path.join(root, p);
        if (p.startsWith('/api/') || !/^(\/popout\/|\/shared\/|\/js\/|\/css\/|\/data\/)/.test(p) || file.includes('..') || !fs.existsSync(file) || !fs.statSync(file).isFile()) { res.writeHead(404); return res.end('{}'); }
        res.writeHead(200, { 'content-type': TYPES[path.extname(file)] || 'application/octet-stream' });
        res.end(fs.readFileSync(file));
    });
});
const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
const TOKEN = `${b64({ alg: 'RS256', typ: 'JWT' })}.${b64({ sub: '80', exp: Math.floor(Date.now() / 1000) + 3600 })}.sig`;
const FACTS = `(() => {
    const box = (n) => { if (!n || !n.offsetWidth) return null; const r = n.getBoundingClientRect(); return { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) }; };
    const row = document.querySelector('.chat-settings-panel [data-voice-row]');
    const act = row && row.querySelector('.csp-voice-act');
    const picker = document.querySelector('.ovp');
    return JSON.stringify({
        panel: !!document.querySelector('.chat-settings-panel'), row: row ? row.innerText.replace(/\\s+/g, ' ').trim() : null,
        name: row?.querySelector('.csp-voice-name')?.textContent || null, note: row?.querySelector('.csp-voice-note')?.textContent || '',
        act: act ? { tag: act.tagName, text: act.textContent, href: act.getAttribute('href'), box: box(act) } : null,
        play: box(row && row.querySelector('.csp-voice-play')), playLabel: row?.querySelector('.csp-voice-play')?.getAttribute('aria-label') || null,
        picker: picker ? { sheet: picker.classList.contains('is-sheet'), box: box(picker), title: picker.querySelector('.ovp-head')?.textContent.trim(),
            secs: [...picker.querySelectorAll('.ovp-sec')].map((s) => s.textContent), rows: [...picker.querySelectorAll('.ovp-row')].map((r) => r.querySelector('.ovp-t b').textContent),
            chosen: [...picker.querySelectorAll('.ovp-row[aria-selected="true"]')].map((r) => r.dataset.id), search: !!picker.querySelector('.ovp-find input') } : null,
        wide: document.documentElement.scrollWidth, width: innerWidth });
})()`;
const frames = `new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))`;

(async () => {
    await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-your-voice-'));
    const browser = await h.launch({ tmpDir: tmp, args: ['--autoplay-policy=no-user-gesture-required'] });
    const base = `http://127.0.0.1:${server.address().port}`;
    const open = async (width, { signedIn }) => {
        const p = await h.openPage(browser, await browser.newContext(), { width, height: width < 700 ? 844 : 800 });
        if (signedIn) await p.send('Page.addScriptToEvaluateOnNewDocument', { source: `try { localStorage.setItem('token', ${JSON.stringify(TOKEN)}); } catch {}` });
        await p.goto(`${base}/popout/global`, { maxMs: 15000 });
        await h.eventually(async () => assert.ok(await p.evaluate(`typeof toggleChatSettings === 'function' && typeof _voiceRow === 'function'`)), { timeout: 15000, every: 50 });
        if (signedIn) await h.eventually(async () => assert.ok(await p.evaluate('!!currentUser')), { timeout: 15000, every: 50 });
        const facts = async () => { await p.evaluate(frames); return JSON.parse(await p.evaluate(FACTS)); };
        const click = async (s) => { await p.evaluate(`document.querySelector(${JSON.stringify(s)}).click()`); return facts(); };
        const settings = async () => {
            if (!(await facts()).panel) await click('#pc-btn-settings');
            await h.eventually(async () => assert.ok(!/Loading/.test((await facts()).row || 'Loading'), 'the row has loaded'), { timeout: 10000, every: 50 });
            await p.evaluate(`document.querySelector('.chat-settings-panel [data-voice-row]').scrollIntoView({ block: 'center' })`);
            return facts();
        };
        const pickerOpen = async () => { await click('.chat-settings-panel .csp-voice-act'); await h.eventually(async () => assert.ok((await facts()).picker, 'the picker opened'), { timeout: 10000, every: 50 }); return facts(); };
        const choose = async (id) => { await p.evaluate(`document.querySelector('.ovp-row[data-id=${JSON.stringify(id)}]').click()`); await h.eventually(async () => assert.ok(!(await facts()).picker && !/Saving/.test((await facts()).note)), { timeout: 10000, every: 50 }); return facts(); };
        const shot = async (name) => { if (!process.env.OV_SHOTS) return; const r = await p.send('Page.captureScreenshot', { format: 'png' }); fs.writeFileSync(path.join(process.env.OV_SHOTS, `${name}.png`), Buffer.from(r.data, 'base64')); };
        return { p, facts, click, settings, pickerOpen, choose, shot };
    };
    try {
        for (const width of [1080, 390]) {
            // Signed out: a voice needs an account, with the sign-in that comes back here.
            S.chat = 'ready'; S.inventory = true; S.equipped = null; S.puts = []; S.samples = [];
            const out = await open(width, { signedIn: false });
            let f = await out.settings();
            assert.match(f.row, /^Your voice A voice needs an account\. Sign in$/, width);
            assert.deepStrictEqual([f.act.tag, f.act.href], ['A', '/api/auth/sso/login?next=%2Fpopout%2Fglobal']);
            assert.strictEqual(f.play, null, 'nothing to play signed out');
            assert.ok(f.wide <= f.width, `no sideways scroll signed out at ${width}`);
            await out.shot(`signed-out-${width}`);
            await out.p.close();

            // Signed in, nothing worn: a voice picked for their name, and Change opens the picker in place.
            const w = await open(width, { signedIn: true });
            f = await w.settings();
            assert.strictEqual(f.name, 'Picked for your name');
            assert.strictEqual(f.play, null, 'no sample for a voice picked by name');
            assert.deepStrictEqual([f.act.tag, f.act.text], ['BUTTON', 'Change']);
            if (width < 700) assert.ok(f.act.box.h >= 44, `a 44 px target on touch (${f.act.box.h})`);
            f = await w.pickerOpen();
            assert.strictEqual(f.picker.sheet, width < 700, 'a sheet on a phone, a popover on a computer');
            assert.strictEqual(f.picker.title, 'Your voice');
            assert.ok(f.picker.search, 'it can be searched');
            assert.deepStrictEqual(f.picker.secs, ['Yours', 'Free']);
            assert.deepStrictEqual(f.picker.rows, ['A voice picked for my name', 'Karen', 'Gary', 'Brenda'], 'yours, then only the free voices, none twice');
            assert.deepStrictEqual(f.picker.chosen, [''], 'the voice picked for their name is the chosen one');
            assert.ok(f.picker.box.x >= 0 && f.picker.box.x + f.picker.box.w <= f.width, 'the picker fits the window');
            await w.p.evaluate(`(() => { const i = document.querySelector('.ovp-find input'); i.value = 'bre'; i.dispatchEvent(new Event('input', { bubbles: true })); })()`);
            await h.eventually(async () => assert.deepStrictEqual((await w.facts()).picker.rows, ['Brenda'], 'search narrows it'), { timeout: 5000, every: 50 });
            await w.shot(`picker-${width}`);

            // One chosen: saved, said in one line, the settings still open, and its sample plays.
            f = await w.choose('brenda');
            assert.deepStrictEqual(S.puts.pop(), { auth: true, body: { voice: 'brenda' } });
            assert.ok(f.panel, 'picking did not close the settings');
            assert.strictEqual(f.name, 'Brenda');
            assert.strictEqual(f.note, 'Your next message uses Brenda.');
            assert.strictEqual(f.playLabel, 'Hear Brenda');
            if (width < 700) assert.ok(f.play.h >= 44 && f.play.w >= 44, 'the play button is a 44 px target on touch');
            await w.click('.chat-settings-panel .csp-voice-play');
            await h.eventually(async () => assert.deepStrictEqual(S.samples, ['brenda'], 'Chat was asked for its sample'), { timeout: 5000, every: 50 });
            assert.ok(f.wide <= f.width, `no sideways scroll signed in at ${width}`);
            await w.shot(`chosen-${width}`);

            // Back to a voice picked for their name.
            await w.pickerOpen();
            assert.deepStrictEqual((await w.facts()).picker.chosen, ['brenda']);
            f = await w.choose('');
            assert.deepStrictEqual(S.puts.pop().body, { voice: null });
            assert.strictEqual(f.name, 'Picked for your name');
            assert.strictEqual(f.note, 'Your next message uses a voice picked for your name.');

            // Opened again, the settings show what is worn now.
            S.equipped = 'karen';
            await w.click('#pc-btn-settings');
            f = await w.settings();
            assert.deepStrictEqual([f.name, f.note], ['Karen', '']);

            // Inventory cannot take a pick yet (404): one line, and a link to the inventory from then on.
            S.inventory = false;
            await w.pickerOpen();
            f = await w.choose('gary');
            assert.deepStrictEqual(S.puts.pop().body, { voice: 'gary' });
            assert.strictEqual(f.name, 'Karen', 'the voice stays as it was');
            assert.strictEqual(f.note, 'Picking here is not ready yet. Change it in your inventory.');
            assert.deepStrictEqual([f.act.tag, f.act.href], ['A', 'https://openvibe.my/inventory']);
            await w.shot(`inventory-missing-${width}`);
            await w.p.close();

            // Chat without free voices (old list, or no list at all): the voice and a link, no picker, no sample.
            for (const chat of ['old', 'missing']) {
                S.chat = chat; S.inventory = true; S.equipped = 'karen'; S.puts = [];
                const m = await open(width, { signedIn: true });
                f = await m.settings();
                assert.strictEqual(f.name, 'Karen', chat);
                assert.deepStrictEqual([f.act.tag, f.act.text, f.act.href], ['A', 'Change', 'https://openvibe.my/inventory'], chat);
                assert.strictEqual(f.play, null, `no sample route without Chat's part (${chat})`);
                assert.ok(f.wide <= f.width, `no sideways scroll (${chat}, ${width})`);
                if (chat === 'old') await m.shot(`chat-missing-${width}`);
                await m.p.close();
            }
            assert.strictEqual(S.puts.length, 0);
        }
        console.log('chat-your-voice-chrome: signed out, signed in, one chosen, and the parts missing, at 390 and 1080 px');
    } finally { await browser.close(); server.close(); fs.rmSync(tmp, { recursive: true, force: true }); }
})().catch((e) => { console.error(e); process.exit(1); });
