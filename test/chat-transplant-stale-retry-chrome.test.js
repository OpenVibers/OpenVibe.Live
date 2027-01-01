'use strict';
// The channel page changes chat surfaces while history is unavailable. Exercise the actual DOM transplant
// and the retry's instant-paint decision in Chrome, using made-up rows only. No socket, API or app boot.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const h = require('openvibe-shared/browser-harness');
const chrome = require('./helpers/chrome');
const { BUILTIN_THEMES } = require('openvibe-shared/builtin-themes');
chrome.needChrome('chat-transplant-stale-retry-chrome');
const src = fs.readFileSync(path.join(__dirname, '../public/js/chat.js'), 'utf8');
function between(start, end) {
    const a = src.indexOf(start), b = src.indexOf(end, a + start.length);
    assert.ok(a >= 0 && b > a, start);
    return src.slice(a, b);
}
const fn = name => between(`function ${name}(`, '\n}\n') + '\n}';
const move = between('const nextMsgs = nextTargetId ? document.getElementById(nextTargetId) : null;', '// Draft continuity:');
const paint = between('const roomChanged = messages.dataset.room !== room;', 'if (_chatHydrateRoom !== room || !_chatHydrating)');
const helpers = ['_chatNewestId', '_chatIsScrollPart', '_chatRowCount'].map(fn).join('\n');
function fixture({ reverse, cache, different = false, empty = false }) {
    const oldId = reverse ? 'offline-chat-messages' : 'chat-messages';
    const nextTargetId = reverse ? 'chat-messages' : 'offline-chat-messages';
    const oldRoom = reverse ? 'channel-before' : 'stream-before';
    const room = reverse ? 'stream-after' : 'channel-after';
    const channelUserId = 7;
    const channel = different ? '8' : String(channelUserId), streamId = reverse ? 15 : null;
    const prevMsgs = document.getElementById(oldId), messages = document.getElementById(nextTargetId);
    prevMsgs.dataset.room = oldRoom; prevMsgs.dataset.channel = String(channelUserId);
    delete messages.dataset.channel; delete messages.dataset.room;
    const fresh = document.createElement('div');
    fresh.className = 'chat-msg'; fresh.dataset.msgId = '12'; fresh.textContent = 'Newest visible line';
    prevMsgs.replaceChildren(...(empty ? [] : [fresh]));
    messages.replaceChildren();
    let catchups = 0, paints = 0, _chatHydrating = false, _chatPinned = false;
    const _catchUpRejoinedStream = async () => { catchups++; throw Error('fixture unavailable'); };
    const hydrateActiveChatHistory = async () => { paints++; };
    const _chatCacheRead = () => cache ? { text: 'Old saved line' } : null;
    const _historyPieces = cached => [cached];
    const chatEl = { messages };
    const _renderHistoryOffscreen = (_chatEl, row) => { const el = document.createElement('div'); el.className = 'chat-msg'; el.textContent = row.text; return el; };
    const _swapChatHistory = (container, row) => { paints++; container.replaceChildren(row); };
    // Inserted verbatim from the same-channel branch in initChat; no session or transport operations.
    moveBlock();
    const stamped = messages.dataset.channel || '';
    return retry().catch(() => {}).then(() => ({ stamped, sameNode: messages.firstElementChild === fresh,
        text: messages.textContent.trim(), catchups, paints, fits: document.documentElement.scrollWidth <= innerWidth }));
    function moveBlock() { /* MOVE */ }
    async function retry() { const clear = false; /* PAINT */ }
}
const source = fixture.toString().replace('/* MOVE */', move).replace('/* PAINT */', paint);
(async () => {
    const browser = await chrome.start();
    let failures = 0, checked = 0;
    try {
        for (const theme of ['paper', 'vibe']) for (const width of [390, 1280]) {
            const palette = BUILTIN_THEMES.find(t => t.id === theme).variables;
            const colors = Object.entries(palette).map(([k, v]) => `${k}:${v}`).join(';');
            const html = `<!doctype html><html data-theme="${theme}" data-ov-motion="off"><meta name="viewport" content="width=device-width,initial-scale=1"><meta http-equiv="Content-Security-Policy" content="default-src 'none';style-src 'unsafe-inline'"><style>:root{${colors}}body{background:var(--bg-primary);color:var(--text-primary);font:16px sans-serif}.chat-msg{overflow-wrap:anywhere}</style><div id="chat-messages"></div><div id="offline-chat-messages"></div></html>`;
            const context = await browser.newContext();
            const p = await h.openPage(browser, context, { width, height: 740, block: ['https://*', 'http://*'] });
            try {
                await p.goto('data:text/html;base64,' + Buffer.from(html).toString('base64'));
                for (const reverse of [false, true]) for (const cache of [false, true]) for (const state of ['same', 'different', 'empty']) {
                    const label = `${theme} ${width} ${reverse ? 'offline→live' : 'live→offline'} cache=${cache} ${state}`;
                    const value = await p.evaluate(`(async()=>{${helpers}\nreturn (${source})(${JSON.stringify({ reverse, cache, different: state === 'different', empty: state === 'empty' })});})()`);
                    checked++;
                    try {
                        assert.ok(value.fits, label);
                        if (state === 'same') assert.deepEqual([value.stamped, value.sameNode, value.text, value.catchups, value.paints], ['7', true, 'Newest visible line', 2, 0], label);
                        else {
                            assert.equal(value.sameNode, false, label);
                            assert.equal(value.catchups, state === 'empty' ? 0 : 1, label);
                            assert.equal(value.text, cache ? 'Old saved line' : 'Loading history…', label);
                        }
                    } catch (error) { failures++; console.error(`${label}: ${JSON.stringify(value)}`, error.message); }
                }
                assert.deepEqual(chrome.thrown(p), []);
            } finally { await p.close(); await context.dispose(); }
        }
    } finally { await browser.close(); }
    console.log(`chat-transplant-stale-retry-chrome: ${checked - failures}/${checked} cases`);
    assert.equal(failures, 0);
})().catch(error => { console.error(error); process.exitCode = 1; });
