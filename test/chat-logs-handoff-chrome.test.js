'use strict';
// Modal handoff only: the receiving dialog is a local dummy. No chat-log
// lookup, account, session, or service is used by this test.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const root = path.join(__dirname, '..');
const chat = fs.readFileSync(path.join(root, 'public/js/chat.js'), 'utf8');
const app = fs.readFileSync(path.join(root, 'public/js/app.js'), 'utf8');
const button = chat.match(/<button[^\n]*onclick="([^"]*ctxViewLogs\([^"]*)"[^\n]*>[^\n]*View Chat Logs<\/button>/);
assert.ok(button, 'the View Chat Logs action is rendered');
const handler = button[1].replace(/\$\{esc\(username\)\}/g, 'fixture').replace(/\$\{data\.user\.id\}/g, 'example');
const close = app.match(/function closeModal\(\) \{[\s\S]*?\n\}/)[0];

// The destination already closes the old modal before it opens its own.
// Use the real close implementation but never execute any data-loading code.
let shown = true, closed = 0, opened = 0;
const overlay = { classList: { remove(name) { assert.equal(name, 'show'); shown = false; } } };
const sandbox = {
    document: { getElementById: id => id === 'modal-overlay' ? overlay : null },
    _ovDialogSeq: 0, ovTopLayer() { closed++; },
    ctxViewLogs(...args) {
        assert.deepEqual(args, ['fixture', 'example']);
        sandbox.closeModal();
        assert.equal(shown, false, 'the original dialog closes before the replacement opens');
        shown = true; opened++;
    }
};
vm.createContext(sandbox);
vm.runInContext(close + '\n' + handler, sandbox);
assert.equal(shown, true, 'the replacement dialog must remain open');
assert.equal(opened, 1, 'one replacement opens');
assert.equal(closed, 1, 'only the original is closed');
// The ordinary close action remains effective.
sandbox.closeModal();
assert.equal(shown, false, 'the close control still closes the replacement');
console.log('chat-logs-handoff: original closed, replacement stays open, explicit close still works');

const h = require('openvibe-shared/browser-harness');
if (process.env.OV_SKIP_BROWSER === '1' || !h.findChrome()) {
    console.log('chat-logs-handoff browser: skipped (no Chrome)');
    process.exit(0);
}
const { BUILTIN_THEMES } = require('openvibe-shared/builtin-themes');
const { localChromeArgs } = require('./helpers/chrome-ready');
const http = require('node:http');
const html = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><link rel="stylesheet" href="/style.css"></head><body>
<div id="modal-overlay" class="modal-overlay show"><div class="modal"><div id="modal-content">
<div class="admin-tools-modal"><div class="at-section at-actions"><h4>Quick Actions</h4><div class="at-action-grid">${button[0].replace(button[1], handler)}</div></div></div>
</div></div></div>
<script>
let _ovDialogSeq=0, closed=0, opened=0;
function ovTopLayer(){ closed++; }
${close}
function ctxViewLogs() {
    closeModal(); opened++;
    document.getElementById('modal-content').innerHTML = '<div class="chat-logs-modal"><div class="chat-logs-header"><h3>Chat Logs</h3></div><div class="chat-logs-body">Example</div><button class="btn" id="done" onclick="closeModal()">Close</button></div>';
    document.getElementById('modal-overlay').classList.add('show');
}
</script></body></html>`;
const server = http.createServer((req, res) => {
    if (req.url === '/style.css') { res.writeHead(200, {'content-type': 'text/css'}); res.end(fs.readFileSync(path.join(root, 'public/css/style.css'))); return; }
    if (req.url === '/') { res.writeHead(200, {'content-type': 'text/html'}); res.end(html); return; }
    res.writeHead(404); res.end();
});

(async () => {
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const browser = await h.launch({ args: localChromeArgs });
    try {
        for (const width of [390, 1280]) for (const id of ['paper', 'vibe']) {
            const theme = BUILTIN_THEMES.find(t => t.id === id);
            assert.ok(theme);
            const context = await browser.newContext();
            const p = await h.openPage(browser, context, { width, height: 700 });
            try {
                for (const mode of ['keyboard', 'touch']) {
                    await p.goto('http://127.0.0.1:' + server.address().port + '/');
                    await p.send('Page.bringToFront');
                    const r = await p.evaluate(`(() => {
                        const theme=${JSON.stringify(theme)}, root=document.documentElement;
                        root.dataset.theme=theme.id; root.dataset.themeMode=theme.mode;
                        for (const [k,v] of Object.entries(theme.variables)) root.style.setProperty(k,v);
                        const b=document.querySelector('.at-action-btn'), r=b.getBoundingClientRect();
                        b.focus();
                        return {x:r.x+r.width/2,y:r.y+r.height/2,hit:b.contains(document.elementFromPoint(r.x+r.width/2,r.y+r.height/2)),width:r.width,height:r.height,focus:document.activeElement===b};
                    })()`);
                    assert.ok(r.hit && r.focus && r.width >= 44 && r.height >= 44, 'the button can be focused and tapped at 44px');
                    if (mode === 'keyboard') {
                        await p.send('Input.dispatchKeyEvent', {type:'keyDown',key:' ',code:'Space',text:' ',unmodifiedText:' ',windowsVirtualKeyCode:32});
                        await p.send('Input.dispatchKeyEvent', {type:'keyUp',key:' ',code:'Space',windowsVirtualKeyCode:32});
                    } else {
                        await p.send('Emulation.setTouchEmulationEnabled', {enabled:true,maxTouchPoints:1});
                        await p.send('Input.dispatchTouchEvent',{type:'touchStart',touchPoints:[{x:r.x,y:r.y}]});
                        await p.send('Input.dispatchTouchEvent',{type:'touchEnd',touchPoints:[]});
                    }
                    await h.eventually(async () => assert.deepEqual(await p.evaluate(`({
                        show:document.getElementById('modal-overlay').classList.contains('show'),
                        visible:document.querySelector('.chat-logs-modal')?.getBoundingClientRect().height > 0,
                        opened,closed, fits:document.documentElement.scrollWidth <= innerWidth
                    })`), {show:true,visible:true,opened:1,closed:1,fits:true}));
                    await p.evaluate("document.getElementById('done').click()");
                    assert.equal(await p.evaluate("document.getElementById('modal-overlay').classList.contains('show')"), false);
                    console.log('chat-logs-handoff:',width,id,mode,'pass', Math.round(r.width)+'×'+Math.round(r.height));
                }
            } finally { await p.close(); await context.dispose(); }
        }
    } finally { await browser.close(); server.close(); }
})().catch(err => { console.error(err); process.exitCode = 1; server.close(); });
