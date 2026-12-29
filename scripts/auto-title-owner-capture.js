#!/usr/bin/env node
'use strict';
/**
 * The owner check of Auto title (plan 171), on real data: open the real Studio as the owner's own account at 390 and
 * 1280 px, open the Auto title sheet the way a person does ("Your style"), measure it, take a picture, and save nothing.
 *
 *   OV_CAPTURE_TOKEN=<the owner's session token> node scripts/auto-title-owner-capture.js --owner-id <Live user id> \
 *       [--slot <managed stream id>] [--base https://openvibe.live] [--out <dir>] [--with-suggestions]
 *
 * - Every request that is not GET, HEAD or OPTIONS (the beacons a tab sends as it closes too) is stopped in the browser
 *   before it leaves, and listed in the report:
 *   nothing can be saved, turned on or off. A write the sheet tries after it opens fails the check.
 * - Suggested titles can cost an AI call, so their GET is stopped too unless --with-suggestions is given.
 * - Only the account named by --owner-id can pass. Any other account (a QA account) ends "not-owner": it is neither a
 *   pass nor a fail of the owner check. A legacy sheet (the account is outside the v2 pilot, or v2 is off) fails.
 * - The token is read from the environment, given only to the page of --base, and never written or printed.
 *   The pictures show the owner's real titles: they go to --out (a new temporary folder by default), never the repo.
 * Exit: 0 pass, 1 fail, 2 not-owner, 3 could not run.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const h = require('openvibe-shared/browser-harness');

const WIDTHS = [390, 1280];
const READS = new Set(['GET', 'HEAD', 'OPTIONS']);
const SMELL = /(?:^|[\s·(:])(?:null|undefined|NaN|Invalid Date|\[object Object\])(?=[\s.,;:)·]|$)/;

function parseArgs(argv) {
    const o = { base: 'https://openvibe.live', ownerId: null, slot: null, out: null, withSuggestions: false };
    for (let i = 0; i < argv.length; i++) {
        const a = argv[i];
        if (a === '--with-suggestions') o.withSuggestions = true;
        else if (a === '--base') o.base = String(argv[++i] || '').replace(/\/+$/, '');
        else if (a === '--owner-id') o.ownerId = Number(argv[++i]);
        else if (a === '--slot') o.slot = Number(argv[++i]);
        else if (a === '--out') o.out = argv[++i];
        else throw new Error(`unknown option ${a}`);
    }
    if (!Number.isSafeInteger(o.ownerId) || o.ownerId < 1) throw new Error('--owner-id <Live user id> is required');
    if (o.slot !== null && (!Number.isSafeInteger(o.slot) || o.slot < 1)) throw new Error('--slot must be a managed stream id');
    if (!/^https?:\/\/[^/]+$/.test(o.base)) throw new Error('--base must be an origin like https://openvibe.live');
    return o;
}

/** Same-origin paths are kept without their query; other hosts keep only their origin and path. */
function where(url, base) {
    try { const u = new URL(url); return u.origin === base ? u.pathname : u.origin + u.pathname; } catch { return '?'; }
}

/** What one width found → the problems that fail it (an empty list passes). */
function problems(w) {
    const out = [];
    if (!w.v2) {
        // The page falls back to the legacy controls when its settings read fails too: say which it was.
        const ok = Number.isInteger(w.settingsStatus) && w.settingsStatus >= 200 && w.settingsStatus < 300;
        out.push(ok ? 'the legacy Auto title controls are mounted, not the v2 sheet'
            : `the Auto title settings read failed (${w.settingsStatus || 'no answer'}), so the page fell back to the legacy controls`);
    }
    if (!w.opened) out.push('the Auto title sheet did not open');
    if (w.sheetWrites.length) out.push(`the sheet tried to write: ${w.sheetWrites.join(', ')}`);
    if (w.overflowX > 0) out.push(`sideways scroll of ${w.overflowX} px`);
    if (w.offscreen) out.push('the sheet is wider than the screen');
    if (w.smallTargets.length) out.push(`targets under 44 px: ${w.smallTargets.join(', ')}`);
    if (w.smells.length) out.push(`placeholder text: ${w.smells.join(' | ')}`);
    if (w.missing.length) out.push(`missing controls: ${w.missing.join(', ')}`);
    if (w.suggestions !== null && w.suggestions > 10) out.push(`${w.suggestions} suggested titles (at most 10)`);
    // Asked for and not answered: an empty list from a failed or unfinished read is not "no suggestions".
    if (w.suggestions !== null && !(Number.isInteger(w.suggestionsStatus) && w.suggestionsStatus >= 200 && w.suggestionsStatus < 300)) {
        out.push(`the suggested titles read failed (${w.suggestionsStatus || 'no answer'}), so they were not measured`);
    }
    return out;
}

function verdict(report) {
    const who = report.account;
    if (!who || who.id !== report.ownerId || report.widths.some((w) => w.slotOwner !== report.ownerId)) {
        return { verdict: 'not-owner', reasons: ['the signed-in account or the slot is not the owner\'s: this capture cannot pass or fail the owner check'] };
    }
    const reasons = report.widths.flatMap((w) => problems(w).map((p) => `${w.width} px: ${p}`));
    return { verdict: reasons.length ? 'fail' : 'pass', reasons };
}

async function captureWidth(browser, o, token, width) {
    const context = await browser.newContext();
    const page = await h.openPage(browser, context, { width, height: width < 700 ? 844 : 900 });
    const writes = [];
    const marks = [];
    const suggestReads = [];
    let phase = 'load';
    let paused = 0;
    let intercepting = false;
    // Closing a tab runs its pagehide handlers, and the beacons they send (Shared's release-watch, "this tab ended")
    // leave after the tab's interception is gone. So the page leaves first, to about:blank, while every write is still
    // stopped, and the tab closes only once none is waiting.
    const leave = async () => {
        if (!intercepting || phase === 'leave') return;
        phase = 'leave';
        await page.goto('about:blank', { quietMs: 300, maxMs: 5000 }).catch(() => {});
        await h.eventually(async () => { if (paused) throw new Error('a request is still paused'); }, { timeout: 5000, every: 50 }).catch(() => {});
    };
    try {
        page.on('Fetch.requestPaused', (p) => {
            const method = String(p.request.method || 'GET').toUpperCase();
            const at = where(p.request.url, o.base);
            const isSuggest = /\/title-suggestions$/.test(at);
            paused++;
            const done = () => { paused--; };
            if (READS.has(method) && (!isSuggest || o.withSuggestions) && phase !== 'leave') {
                page.send('Fetch.continueRequest', { requestId: p.requestId }).then(done, done);
                return;
            }
            if (!READS.has(method)) writes.push({ phase, method, at });
            page.send('Fetch.failRequest', { requestId: p.requestId, errorReason: 'BlockedByClient' }).then(done, done);
        });
        page.on('Network.responseReceived', (p) => {
            const at = where(p.response.url, o.base);
            const sugg = /^\/api\/streams\/managed\/(\d+)\/title-suggestions$/.exec(at);
            if (sugg) { suggestReads.push({ slot: Number(sugg[1]), status: p.response.status }); return; }
            const hit = /^\/api\/streams\/managed\/(\d+)\/auto-title$/.exec(at);
            if (!hit) return;
            const hdr = Object.fromEntries(Object.entries(p.response.headers || {}).map(([k, v]) => [k.toLowerCase(), v]));
            marks.push({ slot: Number(hit[1]), status: p.response.status, v2: hdr['x-openvibe-auto-title'] === '2' });
        });
        await page.send('Fetch.enable', { patterns: [{ urlPattern: '*', requestStage: 'Request' }] });
        intercepting = true;
        const seed = { origin: o.base, token, slot: o.slot };
        await page.send('Page.addScriptToEvaluateOnNewDocument', { source: `(() => { const s = ${JSON.stringify(seed)};
            if (location.origin !== s.origin) return;
            try { localStorage.setItem('token', s.token); if (s.slot) localStorage.setItem('openvibe-ws-last-slot', String(s.slot)); } catch { /* no storage */ }
        })();` });
        await page.goto(`${o.base}/broadcast`, { maxMs: 20000 });
        await h.eventually(async () => {
            if (!await page.evaluate('!!(typeof currentUser !== "undefined" && currentUser && document.getElementById("gl-auto-how") && typeof _glAuto !== "undefined" && _glAuto && _glAuto.msId)')) throw new Error('Studio did not load signed in');
        }, { timeout: 20000, every: 200 });
        if (o.slot && await page.evaluate(`_wsState.selectedMs && _wsState.selectedMs.id`) !== o.slot) {
            await page.evaluate(`_wsSelectStream(${o.slot})`);
            await h.eventually(async () => { if (await page.evaluate(`_glAuto && _glAuto.msId`) !== o.slot) throw new Error(`slot ${o.slot} did not open`); }, { timeout: 15000, every: 200 });
        }
        const seen = await page.evaluate(`({ id: Number(currentUser.id), slot: Number(_wsState.selectedMs.id), slotOwner: Number(_wsState.selectedMs.user_id), v2: _glAuto.v2 === true, enabled: !!_glAuto.enabled, mode: _glAuto.mode || null })`);
        const read = marks.filter((x) => x.slot === seen.slot).pop() || null;
        phase = 'sheet';
        await page.evaluate('document.getElementById("gl-auto-how").click()');
        const sel = seen.v2 ? 'dialog#gl-auto-sheet[open]' : '#gl-ideas:not([hidden])';
        let opened = true;
        try {
            await h.eventually(async () => { if (!await page.evaluate(`!!document.querySelector(${JSON.stringify(sel)})`)) throw new Error('closed'); }, { timeout: 5000, every: 100 });
            if (seen.v2) {
                await h.eventually(async () => {
                    if (await page.evaluate('!!document.querySelector("#gl-auto-sheet .gl-auto-suggestions-empty") && document.querySelector("#gl-auto-sheet .gl-auto-suggestions-empty").textContent.startsWith("Thinking")')) throw new Error('loading');
                }, { timeout: 15000, every: 200 }).catch(() => {});
            }
        } catch { opened = false; }
        await page.settle({ quietMs: 500, maxMs: 5000 });
        const m = await page.evaluate(`(() => {
            const sheet = document.querySelector(${JSON.stringify(sel)});
            const vw = window.innerWidth;
            const out = { overflowX: Math.max(0, document.documentElement.scrollWidth - vw), offscreen: false, smallTargets: [], text: '', missing: [], suggestions: null, empty: null };
            if (!sheet) return out;
            const r = sheet.getBoundingClientRect();
            out.offscreen = r.left < -1 || r.right > vw + 1;
            out.text = sheet.innerText;
            for (const el of sheet.querySelectorAll('button, input:not([type=radio]), textarea, select, summary, .ovk-seg-item span')) {
                const b = el.getBoundingClientRect();
                if (!b.width || !b.height || getComputedStyle(el).visibility === 'hidden') continue;
                if (b.height < 44 || (el.matches('.ovk-icon-btn') && b.width < 44)) out.smallTargets.push((el.id ? '#' + el.id : el.className.split(' ')[0] || el.tagName.toLowerCase()) + ' ' + Math.round(b.width) + 'x' + Math.round(b.height));
            }
            const need = ${seen.v2} ? ['#gl-auto-keyword', '#gl-auto-seed', 'input[name="gl-auto-mode"][value="auto"]', 'input[name="gl-auto-mode"][value="lock"]', '#gl-auto-instructions', '.gl-auto-save'] : ['#gl-auto-instructions'];
            out.missing = need.filter((q) => !sheet.querySelector(q));
            if (${seen.v2}) { out.suggestions = sheet.querySelectorAll('.gl-auto-suggestion').length; const e = sheet.querySelector('.gl-auto-suggestions-empty'); out.empty = e ? e.textContent : null; }
            return out;
        })()`);
        const shot = await page.send('Page.captureScreenshot', { format: 'png' });
        const file = path.join(o.out, `auto-title-owner-${width}.png`);
        fs.writeFileSync(file, Buffer.from(shot.data, 'base64'));
        const lines = m.text.split('\n').map((s) => s.trim()).filter(Boolean);
        await leave();
        return {
            width, account: seen.id, slot: seen.slot, slotOwner: seen.slotOwner, v2: seen.v2, serverMarked: !!(read && read.v2),
            settingsStatus: read ? read.status : null,
            enabled: seen.enabled, mode: seen.v2 ? seen.mode : null, opened,
            suggestions: o.withSuggestions ? m.suggestions : null, suggestionsNote: o.withSuggestions ? m.empty : 'not requested (pass --with-suggestions)',
            // The last suggested-titles answer for this slot (null: none came, the read is still waiting or failed on the way).
            suggestionsStatus: o.withSuggestions ? ((suggestReads.filter((x) => x.slot === seen.slot).pop() || {}).status ?? null) : null,
            overflowX: m.overflowX, offscreen: m.offscreen, smallTargets: m.smallTargets, missing: m.missing,
            smells: lines.filter((s) => SMELL.test(s)).slice(0, 5),
            sheetWrites: writes.filter((x) => x.phase === 'sheet').map((x) => `${x.method} ${x.at}`),
            blockedOnLoad: writes.filter((x) => x.phase === 'load').map((x) => `${x.method} ${x.at}`),
            blockedOnLeave: writes.filter((x) => x.phase === 'leave').map((x) => `${x.method} ${x.at}`),
            screenshot: file,
        };
    } finally {
        await leave();
        await page.close();
        await context.dispose();
    }
}

async function capture(o, token) {
    if (!token) throw new Error('set OV_CAPTURE_TOKEN to the owner\'s session token');
    o.out = o.out || fs.mkdtempSync(path.join(os.tmpdir(), 'ov-auto-title-owner-'));
    fs.mkdirSync(o.out, { recursive: true });
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-auto-title-chrome-'));
    const browser = await h.launch({ tmpDir: tmp });
    const report = { base: o.base, ownerId: o.ownerId, withSuggestions: o.withSuggestions, at: new Date().toISOString(), account: null, widths: [] };
    try {
        for (const width of WIDTHS) report.widths.push(await captureWidth(browser, o, token, width));
    } finally { await browser.close(); }
    report.account = { id: report.widths[0].account };
    if (report.widths.some((w) => w.account !== report.account.id)) report.account = null;
    Object.assign(report, verdict(report));
    fs.writeFileSync(path.join(o.out, 'report.json'), JSON.stringify(report, null, 2) + '\n');
    return report;
}

if (require.main === module) {
    let o;
    try { o = parseArgs(process.argv.slice(2)); } catch (e) { console.error(e.message); process.exit(3); }
    capture(o, process.env.OV_CAPTURE_TOKEN || '').then((r) => {
        console.log(`${r.verdict}: ${o.out}/report.json`);
        for (const reason of r.reasons) console.log(`  ${reason}`);
        process.exit({ pass: 0, fail: 1, 'not-owner': 2 }[r.verdict]);
    }, (e) => { console.error(`could not run: ${String(e && e.message || e).split('\n')[0]}`); process.exit(3); });
}

module.exports = { parseArgs, where, problems, verdict, capture, WIDTHS };
