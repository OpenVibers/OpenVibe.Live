'use strict';
// Broadcaster's actual settings markup/styles and exact settings methods, with
// deterministic optional roster HTTP replies and no real provider credentials.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const browser = require('openvibe-shared/browser-harness');
const { BUILTIN_THEMES } = require('openvibe-shared/builtin-themes');
const { localChromeArgs } = require('./helpers/chrome-ready');
if (!browser.findChrome()) { console.log('rs-broadcaster-roster-chrome: skipped (no Chrome)'); process.exit(0); }

const root = path.join(__dirname, '../public');
const read = (name) => fs.readFileSync(path.join(root, name), 'utf8');
const part = (text, first, last) => {
    const a = text.indexOf(first), b = text.indexOf(last, a + 1);
    assert.ok(a >= 0 && b > a, first);
    return text.slice(a, b);
};
const methods = part(read('js/broadcast.js'), 'function setRobotStreamerStatus', '/* ── Broadcast Chat Helper');
// The settings methods fence each slot's late replies with the real rsSlotIntent (top of broadcast.js).
const intents = part(read('js/broadcast.js'), 'const _rsSlotIntents', 'async function fetchSlotRsIntegration');
const controls = part(read('fragments/broadcast.html'), '<div class="bc-settings-group" id="bc-rs-settings-group">', '<!-- Video / Broadcast Settings -->');
const fixture = [
    'const broadcastState = { streams: new Map(), robotStreamer: {} };',
    'const _rsSlotIntegrationCache = new Map(); let _robotStreamerIntegrationPromise;',
    'const updateRsRestreamSlotUI = () => {}; const toast = () => {};',
    'let selectedSlot = 1; const _restreamPanelSlotId = () => selectedSlot;',
    'const robot = (id) => ({robot_id: String(id), robot_name: "Fixture " + id, status: id === 33 ? "unknown" : "online", viewers: id === 33 ? null : 2});',
    'const settings = (slot, id, owner) => ({managed_stream_id:slot, owner_id:owner, owner_name:"Fixture " + owner, robot_id:String(id), stream_name:"Saved " + id, has_token:true, enabled:true, mirror_chat:true, robot_list_available:null, available_robots:[]});',
    'let rows = {1:settings(1,32,"account-a"),2:settings(2,52,"account-b")}; const pending = [], saves = [];',
    'const finish = (index, robots, availability = true, overrides = {}) => { const item = pending[index]; item.resolve({ integration: { ...item.before, ...overrides, available_robots: robots.map(robot), robot_list_available: availability } }); };',
    'async function api(url, options = {}) {',
    '  if (url.includes("?")) {',
    '    const slot = +new URL(url, location.href).searchParams.get("managed_stream_id"), before = {...rows[slot]};',
    '    if (url.includes("settings_only=1")) return {integration:before};',
    '    return new Promise((resolve,reject) => pending.push({resolve,reject,before}));',
    '  }',
    '  if (options.method === "PUT") {',
    '    const p = options.body, slot = p.managed_stream_id, before = rows[slot]; saves.push(p);',
    '    const fresh = !!p.token || !!(p.robot_input && p.robot_input !== before.robot_id);',
    '    const current = rows[slot] = {...before, robot_id: p.robot_input || before.robot_id, enabled:p.enabled, mirror_chat:p.mirror_chat};',
    '    return {integration:{...current, available_robots:fresh ? [robot(current.robot_id), robot(37)] : [], robot_list_available:fresh ? true : null}};',
    '  }',
    '  throw Error("unexpected fixture method");',
    '}',
].join('\n');

const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const css = { '/broadcast.css': 'css/features/broadcast.css', '/style.css': 'css/style.css' }[url.pathname];
    if (css) return res.writeHead(200, { 'content-type': 'text/css' }).end(read(css));
    const theme = BUILTIN_THEMES.find((t) => t.id === url.searchParams.get('theme'));
    if (!theme) return res.writeHead(404).end();
    const palette = Object.entries(theme.variables).map(([k, v]) => k + ':' + v).join(';');
    res.writeHead(200, { 'content-type': 'text/html' }).end(
        '<!doctype html><html data-theme="' + theme.id + '" data-theme-mode="' + theme.mode + '"><head><meta name="viewport" content="width=device-width,initial-scale=1"><style>:root{' + palette + '}</style><link rel="stylesheet" href="/style.css"><link rel="stylesheet" href="/broadcast.css"></head><body><main>'
        + controls + '</main><script>' + fixture + '\n' + intents + '\n' + methods + '\nvoid loadRobotStreamerIntegration();</script></body></html>');
});
const state = '(() => {const s=document.querySelector("#bc-rsRobotSelect"),r=broadcastState.robotStreamer;return {slot:r.managedStreamId, selected:s.value, ids:[...s.options].slice(1).map(x=>x.value), label:s.options[0].textContent, available:r.robotListAvailable, mirror:r.mirrorChat, on:r.enabled};})()';
async function verify(page, url) {
    const evalIn = (expr) => page.evaluate(expr);
    const ready = async () => {
        await page.goto(url);
        await browser.eventually(async () => assert.equal(await evalIn('pending.length'), 1));
    };
    const expect = (fields) => browser.eventually(async () => {
        const result = await evalIn(state);
        for (const [key, value] of Object.entries(fields)) assert.deepEqual(result[key], value, key);
    });
    const save = (script = '') => evalIn('(async () => {' + script + '; await saveRobotStreamerIntegration(); return true;})()');
    await ready();
    await evalIn('finish(0,[32,33]),true');
    await expect({selected:'32',ids:['32','33']});
    await save('document.getElementById("bc-rsMirrorChat").checked=false');
    await expect({selected:'32',ids:['32','33'],mirror:false,available:true});
    await save('document.getElementById("bc-rsEnabled").checked=false');
    await expect({selected:'32',ids:['32','33'],on:false,available:true});
    await save('document.getElementById("bc-rsEnabled").checked=true');
    await expect({selected:'32',ids:['32','33'],on:true,available:true});

    await ready();
    await expect({selected:'32',ids:['32'],available:null});
    await save('document.getElementById("bc-rsMirrorChat").checked=false');
    await evalIn('finish(0,[32,33]),true');
    await expect({selected:'32',ids:['32','33'],mirror:false,available:true});

    for (const [command, fields, status] of [
        ['finish(0,[33])', { selected:'32', ids:['33','32'], available:true }, /select/i],
        ['finish(0,[])', { selected:'32', ids:['32'], available:true }, /no robots/i],
        ['finish(0,[],false)', { selected:'32', ids:['32'], available:false }, /unavailable/i],
        ['pending[0].reject(Error("fixture interrupted"))', { selected:'32', ids:['32'], available:false }, /unavailable/i],
    ]) {
        await ready();
        await evalIn(command + ',true');
        await expect(fields);
        await save('document.getElementById("bc-rsMirrorChat").checked=false');
        await expect({...fields, mirror:false});
        assert.match((await evalIn(state)).label, status);
    }

    await ready();
    await evalIn('(async () => {selectedSlot = 2; await loadRobotStreamerIntegration(); finish(0,[32,33]); return true;})()');
    await expect({ slot:2, selected:'52', ids:['52'], available:null });
    await evalIn('finish(1,[52,53]),true');
    await expect({ slot:2, selected:'52', ids:['52','53'], available:true });

    // Changing accounts while looking at the same slot replaces the roster
    // context. Even a late successful response for the old account is obsolete.
    await ready();
    await evalIn('(async () => {rows[1]=settings(1,62,"new-account"); await loadRobotStreamerIntegration(); finish(0,[32,33]); return true;})()');
    await expect({ slot:1, selected:'62', ids:['62'], available:null });
    await evalIn('finish(1,[62,63]),true');
    await expect({ slot:1, selected:'62', ids:['62','63'], available:true });

    // A changed target and a rotated credential (even under the same owner and
    // target) start a new roster identity. An older reply must never replace either.
    for (const [script, chosen] of [
        ['document.getElementById("bc-rsRobotInput").value="34"', '34'],
        ['document.getElementById("bc-rsToken").value="fixture-rotation"', '32'],
    ]) {
        await ready();
        await save(script);
        await expect({ selected:chosen, ids:[chosen,'37'], available:true });
        await evalIn('finish(0,[32,33]),true');
        await expect({ selected:chosen, ids:[chosen,'37'], available:true });
        assert.equal(await evalIn('saves.at(-1).robot_input'), chosen);
    }
}
(async () => {
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    let chrome;
    try {
        chrome = await browser.launch({ args: localChromeArgs });
        for (const width of [390,1280]) for (const theme of ['paper','vibe']) {
            const context = await chrome.newContext(), page = await browser.openPage(chrome, context, { width, height: 890 });
            try {
                await verify(page, 'http://127.0.0.1:' + server.address().port + '/?theme=' + theme);
                console.log('rs-broadcaster-roster-chrome: ' + width + 'px ' + theme + ' passed');
            } finally { await page.close(); await context.dispose(); }
        }
    } finally { if (chrome) await chrome.close(); server.close(); }
})().catch((e) => { console.error(e); process.exitCode = 1; });
