'use strict';
/**
 * The dialog after making a clip has Delete, and it asks first (the owner, 12-23: "I want the warning"), in real Chromium at
 * 390 and 1280 px, in Paper and in Vibe, with the site's api() (public/js/app.js) and a scripted server:
 *   - Delete sends nothing until "Delete it" is pressed, "Keep it" and Escape go back, and the browser's own confirm box is
 *     never used; the answer sends one DELETE and closes the dialog; a refusal says why and leaves the dialog usable;
 *   - every answer is one of three: confirmed (2xx), refused (4xx: nothing changed) or unknown (no answer, 5xx): only a
 *     confirmed one is called done, and an unknown one is never called "not deleted" or "not saved". A 404 (also the
 *     answer for a clip this account may not see) is a refusal, not a success;
 *   - rebase-after-save: Save → Skip → reopen shows the saved clip's title and length once the save lands (and after a
 *     save with no answer), so no stale range or title goes out on top of it;
 *   - the work on a clip outlives its dialog: Save → Skip → reopen → Delete, Delete → Skip → reopen → Save, and Delete
 *     twice over two dialogs never run side by side, a deleted clip's dialogs close, it does not open again, and its
 *     pending cuts are dropped (OVClipJobs.drop);
 *   - Save and Delete act as the account that pressed Clip (the initiator): no editor or title prompt opens for another
 *     account (also when it changed while the clip was read), the request names it (X-OV-Expected-Account), also on
 *     api()'s retry after a token refresh and on the title prompt's PUT, and the dialog closes when the account changes;
 *   - Delete's words read at 4.5:1 or better on the dialog in both themes (the theme's --danger-text), 44 px targets.
 *
 *   node test/clip-dialog-delete-chrome.test.js
 */
const assert = require('assert');
const fs = require('fs');
const http = require('http');
const path = require('path');
const h = require('openvibe-shared/browser-harness');
const shared = require('openvibe-shared/files');
const { localChromeArgs } = require('./helpers/chrome-ready');
if (process.env.OV_SKIP_BROWSER === '1' || !h.findChrome()) { console.log('clip-dialog-delete: skipped (no Chrome)'); process.exit(0); }

const root = path.join(__dirname, '..');
const appJs = fs.readFileSync(path.join(root, 'public/js/app.js'), 'utf8');
const from = appJs.indexOf('async function api(');
const apiSource = appJs.slice(from, appJs.indexOf('\n}\n', from) + 3);
assert.ok(from > 0 && apiSource.includes('tryRefreshToken()'), 'the site\'s api() is where it was');

const html = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<link rel="icon" href="data:,"><script src="/theme-loader.js"></script><link rel="stylesheet" href="/style.css"><title>Clip</title></head><body><script>
var currentUser = { id: 7 };
var API = '';
var token = 'tok-7';
localStorage.setItem('token', 'tok-7');   // the editor's Save reads it there
var refreshes = 0;
function authHeaders() { return { Authorization: 'Bearer ' + token }; }
async function tryRefreshToken() { refreshes++; token = 'tok-8'; return true; }   // the refresh brought another account
${apiSource}
window.calls = []; window.bodies = []; window.toasts = []; window.asked = 0; window.drops = []; window.follows = [];
window.confirm = () => { window.asked++; return false; };
window.toast = (text, kind) => window.toasts.push([kind, text]);
window.OVClipJobs = { drop: (id) => drops.push(id), follow: (...a) => follows.push(a) };
var _clipTrimHandlers = {};
const pending = [];
const realFetch = window.fetch.bind(window);
window.fetch = (url, o = {}) => {
    if (!String(url).startsWith('/api/clips/')) return realFetch(url, o);
    const hd = o.headers || {};
    calls.push([o.method || 'GET', String(url), hd['X-OV-Expected-Account'] ?? null, hd.Authorization ?? null]);
    bodies.push(o.body ? JSON.parse(o.body) : null);
    return new Promise((ok, no) => pending.push({ ok, no }));
};
window.reply = (status, body) => pending.shift().ok({ ok: status >= 200 && status < 300, status, headers: new Headers(), json: async () => body });
window.fail = (message) => pending.shift().no(new TypeError(message));   // no answer at all
window.CLIP = (id, duration, title) => ({ id, file_path: 'clips/' + id + '.mp4', vod_id: 1, duration_seconds: duration, title, status: 'ready' });
window.show = (id = 42, by = currentUser ? String(currentUser.id) : '') => _buildClipTrimModal(id, 30, 'A good one', by);
</script><script src="/clip-editor.js"></script></body></html>`;
const files = {
    '/style.css': [path.join(root, 'public/css/style.css'), 'text/css'],
    '/clip-editor.js': [path.join(root, 'public/js/clip-editor.js'), 'text/javascript'],
    '/theme-loader.js': [shared.path('theme-loader.js'), 'text/javascript'],
};
const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    if (url.pathname === '/') { res.writeHead(200, { 'content-type': 'text/html' }); return res.end(html); }
    if (files[url.pathname]) { res.writeHead(200, { 'content-type': files[url.pathname][1] }); return res.end(fs.readFileSync(files[url.pathname][0])); }
    res.writeHead(404); return res.end();
});

const q = (id) => `document.getElementById(${JSON.stringify(id)})`;
const OPEN = `!!${q('clip-trim-overlay')}`;
const OPENED = `document.querySelectorAll('#clip-trim-overlay').length`;
const ASK = `${q('clip-trim-delete')}.click()`;
/** Delete, then the answer to its question, as a person presses them. */
const DELETE = `(${ASK}, ${q('clip-trim-delete-yes')}.click())`;
/** Which of the two rows shows, what the question says, and what holds the focus. */
const ROWS = `(() => { const on = (id) => { const b = document.getElementById(id).getBoundingClientRect(); return b.width > 0 && b.height > 0; };
    return { actions: on('clip-trim-actions'), ask: on('clip-trim-ask'), focus: document.activeElement && document.activeElement.id }; })()`;
const SAVE = `${q('clip-trim-save')}.click()`;
const SKIP = `${q('clip-trim-skip')}.click()`;
const KEY = (key) => `${q('clip-trim-title')}.dispatchEvent(new KeyboardEvent('keydown', { key: '${key}' }))`;
const STATE = `(() => ({ open: ${OPENED}, calls, bodies, follows, toasts, asked, drops, refreshes,
    del: ${q('clip-trim-delete')}?.disabled ?? null, save: ${q('clip-trim-save')}?.disabled ?? null }))()`;
const STATE_KEYS = 'open, calls, toasts, asked, drops, refreshes, del, save';
const reset = 'calls.length = 0; bodies.length = 0; toasts.length = 0; drops.length = 0; follows.length = 0; refreshes = 0; token = "tok-7"';
const DEL = (id, as = '7', auth = 'Bearer tok-7') => ['DELETE', `/api/clips/${id}`, as, auth];
const TRIM = (id) => ['POST', `/api/clips/${id}/trim`, '7', 'Bearer tok-7'];
const READ = (id) => ['GET', `/api/clips/${id}?fresh=1`, null, 'Bearer tok-7'];
/** What the dialog would send: its title, its range, and the length it shows. */
const FORM = `({ title: ${q('clip-trim-title')}.value, start: ${q('clip-trim-start')}.value, end: ${q('clip-trim-end')}.value,
    max: ${q('clip-trim-end')}.max, len: ${q('clip-trim-len-lbl')}.textContent })`;
/** Drag the handles and type a name, as a person would. */
const SET = (start, end, title) => `(() => { const a = ${q('clip-trim-start')}, b = ${q('clip-trim-end')};
    b.value = ${end}; b.dispatchEvent(new Event('input')); a.value = ${start}; a.dispatchEvent(new Event('input'));
    ${q('clip-trim-title')}.value = ${JSON.stringify(title)}; })()`;
const PROMPT = `!!${q('clip-title-overlay')}`;
const UNKNOWN_DEL = (why) => ['warning', `Could not confirm the clip was deleted (${why}): check your clips before pressing again`];
const UNKNOWN_SAVE = (why) => ['warning', `Could not confirm the clip was saved (${why}): it is shown as it is now`];

/** WCAG contrast of the Delete button's words over what is painted under them (any colour syntax, through a canvas). */
const CONTRAST = `(() => {
    const x = document.createElement('canvas').getContext('2d', { willReadFrequently: true });
    const rgba = (c) => { x.clearRect(0, 0, 1, 1); x.fillStyle = '#0000'; x.fillStyle = c; x.fillRect(0, 0, 1, 1); const d = x.getImageData(0, 0, 1, 1).data; return [d[0], d[1], d[2], d[3] / 255]; };
    const over = (top, under) => top.slice(0, 3).map((v, i) => v * top[3] + under[i] * (1 - top[3]));
    const button = ${q('clip-trim-delete')};
    const chain = [];
    for (let el = button; el; el = el.parentElement) chain.unshift(getComputedStyle(el).backgroundColor);
    let ground = [255, 255, 255];
    for (const c of chain) ground = over(rgba(c), ground);
    const ink = over(rgba(getComputedStyle(button).color), ground);
    const lum = (c) => { const [r, g, b] = c.map((v) => { v /= 255; return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; }); return 0.2126 * r + 0.7152 * g + 0.0722 * b; };
    const [a, b] = [lum(ink), lum(ground)].sort((m, n) => n - m);
    return { ratio: Math.round((a + 0.05) / (b + 0.05) * 100) / 100, ink, ground, theme: document.documentElement.getAttribute('data-ov-trying') };
})()`;

(async () => {
    await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
    const browser = await h.launch({ args: localChromeArgs });
    try {
        for (const width of [390, 1280]) {
            for (const theme of ['paper', 'vibe']) {
                const label = `${width} ${theme}`;
                const p = await h.openPage(browser, await browser.newContext(), { width, height: 800 });
                await p.goto(`http://127.0.0.1:${server.address().port}/?ov-try=${theme}`, { maxMs: 8000 });
                const st = async () => p.evaluate(STATE);
                const pick = (s, keys) => Object.fromEntries(keys.split(', ').map((k) => [k, s[k]]));
                await p.evaluate('show()');

                // ── How it looks ──
                const box = await p.evaluate(`(() => { const r = (id) => { const b = document.getElementById(id).getBoundingClientRect(); return { l: b.left, r: b.right, h: b.height, t: b.top }; };
                    return { del: r('clip-trim-delete'), skip: r('clip-trim-skip'), save: r('clip-trim-save'), name: ${q('clip-trim-delete')}.textContent.trim(),
                        wide: document.documentElement.scrollWidth <= innerWidth }; })()`);
                assert.equal(box.name, 'Delete');
                assert.ok(Math.min(box.del.h, box.skip.h, box.save.h) >= 44 && box.wide, `${label}: full-size buttons, no sideways scroll: ${JSON.stringify(box)}`);
                assert.ok(box.del.r + 8 <= box.skip.l && box.skip.r <= box.save.l && Math.abs(box.del.t - box.save.t) < 4, `${label}: Delete stands apart from Save, on its line`);
                const ink = await p.evaluate(CONTRAST);
                assert.equal(ink.theme, theme, `${label}: the theme is applied`);
                assert.ok(ink.ratio >= 4.5, `${label}: Delete reads at ${ink.ratio}:1 (${JSON.stringify(ink)})`);

                // ── It asks first: nothing is sent, "Keep it" and Escape go back, Enter in the name does not save meanwhile ──
                await p.evaluate(`${ASK}; ${KEY('Enter')}`);
                assert.deepEqual(await p.evaluate(ROWS), { actions: false, ask: true, focus: 'clip-trim-keep' }, `${label}: the question takes the buttons' place, the safe answer first`);
                const asks = await p.evaluate(`(() => { const r = (id) => { const b = document.getElementById(id).getBoundingClientRect(); return { l: b.left, r: b.right, h: b.height }; };
                    return { text: ${q('clip-trim-ask-text')}.textContent, keep: r('clip-trim-keep'), yes: r('clip-trim-delete-yes'), wide: document.documentElement.scrollWidth <= innerWidth }; })()`);
                assert.match(asks.text, /^Delete this clip\? .*undo/, `${label}: it says it cannot be undone`);
                assert.ok(Math.min(asks.keep.h, asks.yes.h) >= 44 && asks.keep.r + 8 <= asks.yes.l && asks.wide, `${label}: two full-size answers side by side: ${JSON.stringify(asks)}`);
                await p.evaluate(`${q('clip-trim-keep')}.click()`);
                assert.deepEqual(await p.evaluate(ROWS), { actions: true, ask: false, focus: 'clip-trim-delete' }, `${label}: "Keep it" goes back`);
                await p.evaluate(`${ASK}; ${q('clip-trim-keep')}.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`);
                assert.deepEqual(await p.evaluate(ROWS), { actions: true, ask: false, focus: 'clip-trim-delete' }, `${label}: Escape goes back too`);
                await p.evaluate(`${q('clip-trim-delete-yes')}.click()`);
                assert.deepEqual(pick(await st(), 'open, calls, toasts, asked'), { open: 1, calls: [], toasts: [], asked: 0 }, `${label}: nothing is sent before the answer`);

                // ── Refused: it says why, and everything works again ──
                await p.evaluate(`${DELETE}; ${DELETE}; ${KEY('Enter')}`);
                assert.deepEqual(pick(await st(), STATE_KEYS), { open: 1, calls: [DEL(42)], toasts: [], asked: 0, drops: [], refreshes: 0, del: true, save: true },
                    `${label}: one press, one request naming the account, no Save beside it`);
                await p.evaluate('reply(403, { error: "Not authorized to delete this clip" })');
                assert.deepEqual(pick(await st(), 'open, toasts, del, save'), { open: 1, toasts: [['error', 'Clip not deleted: Not authorized to delete this clip']], del: false, save: false },
                    `${label}: a refusal leaves the dialog as it was`);

                // ── A 404 is not a deletion ──
                await p.evaluate(`${reset}; ${DELETE}`);
                await p.evaluate('reply(404, { error: "Clip not found" })');
                assert.deepEqual(pick(await st(), 'open, toasts, drops, del'), { open: 1, toasts: [['error', 'Clip not deleted: Clip not found']], drops: [], del: false },
                    `${label}: a 404 says the clip was not deleted, and the dialog stays`);

                // ── Deleted ──
                await p.evaluate(`${reset}; ${DELETE}`);
                await p.evaluate('reply(200, { message: "Clip deleted" })');
                assert.deepEqual(pick(await st(), 'open, calls, toasts, asked, drops'), { open: 0, calls: [DEL(42)], toasts: [['success', 'Clip deleted']], asked: 0, drops: [42] },
                    `${label}: deleted: the dialog closes, its cuts are dropped`);
                await p.evaluate('show()');
                assert.equal(await p.evaluate(OPEN), false, `${label}: a deleted clip does not open again`);

                // ── rebase-after-save: Save → Skip → reopen: the reopened dialog waits, then shows the saved clip ──
                await p.evaluate(`${reset}; show(43); ${SET(5, 17.5, 'Better')}; ${SAVE}`);
                await p.evaluate(`${SKIP}; show(43)`);
                assert.deepEqual(pick(await st(), 'open, calls, del, save'), { open: 1, calls: [TRIM(43)], del: true, save: true }, `${label}: the reopened dialog waits for the save`);
                assert.deepEqual(await p.evaluate(FORM), { title: 'A good one', start: '0', end: '30', max: '30', len: '0:30.0' }, `${label}: it opened with the clip as it was`);
                await p.evaluate(`${DELETE}; ${KEY('Enter')}`);
                assert.deepEqual((await st()).calls, [TRIM(43)], `${label}: no Delete or second Save beside the save`);
                await p.evaluate('reply(200, { id: 43, title: "Better", unchanged: false, status: "ready", job_id: null })');
                assert.deepEqual(pick(await st(), 'open, calls, toasts, del, save'), { open: 1, calls: [TRIM(43), READ(43)], toasts: [['success', 'Clip trimmed & saved!']], del: true, save: true },
                    `${label}: once saved, the open dialog reads the clip again before anything can be pressed`);
                await p.evaluate(KEY('Enter'));
                assert.deepEqual((await st()).calls, [TRIM(43), READ(43)], `${label}: no Save with the stale range while it reads`);
                await p.evaluate('reply(200, { clip: CLIP(43, 12.5, "Better") })');
                assert.deepEqual(await p.evaluate(FORM), { title: 'Better', start: '0', end: '12.5', max: '12.5', len: '0:12.5' }, `${label}: it shows the saved title and length, not the stale ones`);
                assert.deepEqual(pick(await st(), 'del, save'), { del: false, save: false }, `${label}: and is usable again`);
                await p.evaluate(SAVE);
                assert.deepEqual((await st()).bodies.at(-1), { start: 0, end: 12.5, title: 'Better' }, `${label}: its Save sends the saved clip's range and title`);
                await p.evaluate('reply(200, { id: 43, title: "Better", unchanged: true, status: "ready", job_id: null })');
                await p.evaluate(`show(43); ${DELETE}`);
                await p.evaluate('reply(200, { message: "Clip deleted" })');
                assert.deepEqual(pick(await st(), 'open, calls, toasts, drops'), {
                    open: 0, calls: [TRIM(43), READ(43), TRIM(43), DEL(43)], toasts: [['success', 'Clip trimmed & saved!'], ['success', 'Clip saved!'], ['success', 'Clip deleted']], drops: [43],
                }, `${label}: then deleted, and nothing said after it`);

                // ── A Save with no answer is not called saved or failed: the dialog shows the clip as it is now ──
                await p.evaluate(`${reset}; show(49); ${SET(2, 20, 'Maybe')}; ${SAVE}`);
                await p.evaluate('reply(502, { error: "Failed to save clip" })');
                assert.deepEqual(pick(await st(), 'open, calls, toasts, save'), { open: 1, calls: [TRIM(49), READ(49)], toasts: [UNKNOWN_SAVE('Failed to save clip')], save: true },
                    `${label}: a 5xx: unknown, and the dialog reads the clip again`);
                await p.evaluate(KEY('Enter'));
                assert.equal((await st()).calls.length, 2, `${label}: no second trim on top of a save that may have landed`);
                await p.evaluate('reply(200, { clip: CLIP(49, 18, "Maybe") })');
                assert.deepEqual(await p.evaluate(FORM), { title: 'Maybe', start: '0', end: '18', max: '18', len: '0:18.0' }, `${label}: it shows what the server has`);
                // Refused: nothing changed, so what was typed stays and nothing is read.
                await p.evaluate(`${reset}; ${SET(1, 9, 'Mine')}; ${SAVE}`);
                await p.evaluate('reply(403, { error: "This channel does not let clip makers cut footage from their clips" })');
                assert.deepEqual(pick(await st(), 'open, calls, toasts, save'), {
                    open: 1, calls: [TRIM(49)], toasts: [['error', 'Clip not saved: This channel does not let clip makers cut footage from their clips']], save: false,
                }, `${label}: a refusal says so`);
                assert.deepEqual(await p.evaluate(FORM), { title: 'Mine', start: '1', end: '9', max: '18', len: '0:08.0' }, `${label}: and keeps the edits`);
                // No answer at all: unknown too.
                await p.evaluate(`${reset}; ${SAVE}`);
                await p.evaluate('fail("Failed to fetch")');
                assert.deepEqual(pick(await st(), 'calls, toasts'), { calls: [TRIM(49), READ(49)], toasts: [UNKNOWN_SAVE('Failed to fetch')] }, `${label}: no answer: unknown`);
                await p.evaluate('reply(200, { clip: CLIP(49, 8, "Mine") })');
                assert.deepEqual(await p.evaluate(FORM), { title: 'Mine', start: '0', end: '8', max: '8', len: '0:08.0' }, `${label}: shown as it is now`);
                // A trim cut again on the server is followed for the account that saved it.
                await p.evaluate(`${reset}; ${SAVE}`);
                await p.evaluate('reply(200, { id: 49, title: "Mine", unchanged: false, status: "processing", job_id: "mjob_49" })');
                assert.deepEqual(pick(await st(), 'open, follows'), { open: 0, follows: [[49, 'mjob_49', {}, 'trim', '7']] }, `${label}: its cut is followed as the saver's`);

                // ── Delete → Skip → reopen → Save: the reopened dialog closes when the delete lands ──
                await p.evaluate(`${reset}; show(44); ${DELETE}`);
                await p.evaluate(`${SKIP}; show(44); ${SAVE}; ${KEY('Enter')}`);
                assert.deepEqual(pick(await st(), 'open, calls, del, save'), { open: 1, calls: [DEL(44)], del: true, save: true }, `${label}: no Save beside the delete`);
                await p.evaluate('reply(200, { message: "Clip deleted" })');
                await p.evaluate('show(44)');
                assert.deepEqual(pick(await st(), 'open, calls, toasts, drops'), { open: 0, calls: [DEL(44)], toasts: [['success', 'Clip deleted']], drops: [44] },
                    `${label}: the clip's dialogs close and it does not open again`);

                // ── Delete twice over two dialogs: one request at a time ──
                await p.evaluate(`${reset}; show(45); ${DELETE}`);
                await p.evaluate(`${KEY('Escape')}; show(45); ${DELETE}`);
                assert.deepEqual((await st()).calls, [DEL(45)], `${label}: the second Delete waits for the first`);
                await p.evaluate('reply(502, { error: "Media service unavailable" })');
                assert.deepEqual(pick(await st(), 'open, toasts, drops, del'), { open: 1, toasts: [UNKNOWN_DEL('Media service unavailable')], drops: [], del: false },
                    `${label}: a 5xx (it may come after Media deleted it) is neither deleted nor "not deleted", and frees the open dialog`);
                await p.evaluate(DELETE);
                await p.evaluate('reply(200, { message: "Clip deleted" })');
                assert.deepEqual(pick(await st(), 'open, calls, toasts'), { open: 0, calls: [DEL(45), DEL(45)], toasts: [UNKNOWN_DEL('Media service unavailable'), ['success', 'Clip deleted']] },
                    `${label}: and its own press deletes once`);
                // No answer at all: unknown as well.
                await p.evaluate(`${reset}; show(50); ${DELETE}`);
                await p.evaluate('fail("Failed to fetch")');
                assert.deepEqual(pick(await st(), 'open, calls, toasts, drops, del'), { open: 1, calls: [DEL(50)], toasts: [UNKNOWN_DEL('Failed to fetch')], drops: [], del: false },
                    `${label}: no answer: unknown, the dialog stays`);
                await p.evaluate(SKIP);

                // ── The account that opened it ──
                await p.evaluate(`${reset}; show(46); currentUser = { id: 8 }; window.dispatchEvent(new CustomEvent('openvibe-auth-changed'))`);
                assert.deepEqual(pick(await st(), 'open, calls'), { open: 0, calls: [] }, `${label}: another account signed in: the dialog closes`);
                for (const press of [DELETE, SAVE]) {
                    await p.evaluate(`currentUser = { id: 7 }; show(46); currentUser = { id: 8 }; ${press}`);
                    assert.deepEqual(pick(await st(), 'open, calls'), { open: 0, calls: [] }, `${label}: switched without an event: ${press} sends nothing`);
                }
                await p.evaluate('currentUser = null; show(46)');
                assert.equal(await p.evaluate(OPEN), false, `${label}: nobody signed in: no dialog`);
                // The initiator: the editor and the title prompt open for the account that pressed Clip, and no other.
                await p.evaluate(`${reset}; currentUser = { id: 8 }; show(47, '7'); openClipTrimEditor(47, '7'); openClipTrimEditor(47); promptClipTitle(47, '7')`);
                assert.deepEqual([await p.evaluate(OPEN), await p.evaluate(PROMPT), (await st()).calls], [false, false, []], `${label}: another account than the initiator: nothing opens, nothing is read`);
                await p.evaluate(`currentUser = { id: 7 }; openClipTrimEditor(47); 0`);
                assert.deepEqual([await p.evaluate(OPEN), (await st()).calls], [false, []], `${label}: no initiator named: nothing opens`);
                await p.evaluate(`openClipTrimEditor(47, '7'); 0`);
                await p.evaluate(`currentUser = { id: 8 }; reply(200, { clip: CLIP(47, 20, 'Kick-off') })`);
                assert.deepEqual([await p.evaluate(OPEN), (await st()).calls], [false, [READ(47)]], `${label}: the account changed while the clip was read: no dialog`);
                await p.evaluate(`currentUser = { id: 7 }; openClipTrimEditor(47, '7'); 0`);
                await p.evaluate(`reply(200, { clip: CLIP(47, 20, 'Kick-off') })`);
                assert.deepEqual([await p.evaluate(OPEN), await p.evaluate(FORM)], [true, { title: 'Kick-off', start: '0', end: '20', max: '20', len: '0:20.0' }], `${label}: the initiator gets it, as read`);
                await p.evaluate(SKIP);
                // A clip that cannot be previewed gets the title prompt, which names the initiator and closes for another.
                await p.evaluate(`${reset}; openClipTrimEditor(48, '7'); 0`);
                await p.evaluate(`reply(200, { clip: { id: 48, title: 'Clip from stream', duration_seconds: 0 } })`);
                assert.equal(await p.evaluate(PROMPT), true, `${label}: the title prompt opens`);
                await p.evaluate(`${q('live-clip-title-input')}.value = 'Named'; ${q('live-clip-title-save')}.click()`);
                assert.deepEqual([(await st()).calls.at(-1), (await st()).bodies.at(-1)], [['PUT', '/api/clips/48/title', '7', 'Bearer tok-7'], { title: 'Named' }], `${label}: its PUT names the initiator`);
                await p.evaluate(`reply(200, { message: 'Clip title updated', title: 'Named' })`);
                await p.evaluate(`${reset}; openClipTrimEditor(48, '7'); 0`);
                await p.evaluate(`reply(200, { clip: { id: 48, title: 'Named', duration_seconds: 0 } })`);
                await p.evaluate(`currentUser = { id: 8 }; ${q('live-clip-title-input')}.value = 'Theirs'; ${q('live-clip-title-save')}.click()`);
                assert.deepEqual([await p.evaluate(PROMPT), (await st()).calls], [false, [READ(48)]], `${label}: switched before the press: no PUT, the prompt goes`);
                await p.evaluate(`currentUser = { id: 7 }; promptClipTitle(42, '7')`);
                assert.equal(await p.evaluate(PROMPT), false, `${label}: a clip deleted here gets no title prompt either`);
                // A token refresh that brings another account: api() retries with the opener's name, the server refuses it.
                await p.evaluate(`${reset}; currentUser = { id: 7 }; show(46); ${DELETE}`);
                await p.evaluate('reply(401, { error: "Token expired" })');
                assert.deepEqual(pick(await st(), 'calls, refreshes'), { calls: [DEL(46), DEL(46, '7', 'Bearer tok-8')], refreshes: 1 }, `${label}: the retry still names the account that opened the dialog`);
                await p.evaluate('reply(409, { error: "You changed accounts since opening this clip: nothing was changed", code: "account_changed" })');
                assert.deepEqual(pick(await st(), 'open, toasts, drops, del'), {
                    open: 1, toasts: [['error', 'Clip not deleted: You changed accounts since opening this clip: nothing was changed']], drops: [], del: false,
                }, `${label}: refused, and not called deleted`);
                await p.close();
            }
        }
        console.log('clip-dialog-delete: it asks first; one answer, one DELETE; success only when confirmed; one action per clip over its dialogs; the opener\'s account only; 4.5:1 in Paper and Vibe');
    } finally {
        await browser.close();
        server.close();
    }
})().catch((e) => { console.error(e); process.exit(1); });
