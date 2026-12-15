'use strict';
// Go Live on a phone and the Preview (12-15, the owner: "Improve layout and design and reorganize on phone vs desktop … The
// preview and test features suck ass cuz it shows a cropped and not full preview and doesn't show you how the stream will
// look nor loads the streams controls and layout, instead its within this page itself … like in horizontal landscape
// layout on phone this page sucks", and the shot of the title being typed with the Test / Go Live bar over the page).
// Seen on a local server with a fake camera at 390x844, 844x390 and 1280x900 (live-phone-harness/goliveshot.js).
//   node test/golive-viewer-preview.test.js
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { parseHTML } = require('linkedom');

const root = path.join(__dirname, '..');
const ws = fs.readFileSync(path.join(root, 'public/js/broadcast-workspace.js'), 'utf8');
const css = fs.readFileSync(path.join(root, 'public/css/features/broadcast.css'), 'utf8');

function fn(name) {
    const at = ws.indexOf(`function ${name}(`);
    assert.ok(at >= 0, `${name} is in broadcast-workspace.js`);
    let depth = 0;
    for (let i = ws.indexOf('{', ws.indexOf(')', at)); i < ws.length; i++) {
        if (ws[i] === '{') depth++;
        else if (ws[i] === '}' && --depth === 0) return ws.slice(at, i + 1);
    }
    throw new Error(`unbalanced ${name}`);
}

// The preview in the card shows the whole picture (it was cropped to fill the box); a tap on it opens the Preview.
assert.match(css, /\.gl-preview video \{[^}]*object-fit: contain;/, 'the whole picture');
assert.ok(/<video id="gl-preview-video"[^>]*onclick="_glPreviewOpen\(\)">/.test(ws), 'a tap opens the Preview');
// Typing on a phone: the bar steps away while a text field has the keyboard (it rode up over the page).
assert.match(css, /@media \(max-width: 899px\) and \(pointer: coarse\) \{\s*body:has\(#page-broadcast\.active :is\(input[^)]*\)[^{]*\):focus\) #page-broadcast \.gl-go-bar \{ display: none; \}/);
// Sideways on a phone: the card has the width, the picture left and the choices right in order.
assert.match(css, /\.gl-card > \.gl-source \{ grid-column: 2; grid-row: 1; \}/);
assert.match(css, /\.gl-card > \.bc-ws-golive-section \{ grid-row: 1 \/ -1; \}/);

// The Preview, drawn into a page: the viewer page's parts, nothing mirrored, Go Live and the studio switch, closes clean.
const { window, document } = parseHTML('<!doctype html><html><body><input id="bc-title" value="Walking around town"><a id="gl-link">OpenVibe.Live/@goosely/irl</a><button id="opener"></button></body></html>');
const calls = [];
const stream = { getAudioTracks: () => [], getVideoTracks: () => [{}], getTracks: () => [{ readyState: 'live' }] };
const ctx = {
    window, document, setInterval: () => 7, clearInterval: () => {}, Date, Math, String, Promise,
    currentUser: { username: 'goosely', display_name: 'Goosely', avatar_url: '' },
    goLiveFromWorkspace: () => calls.push('golive'), _glTestStudio: () => calls.push('studio'),
};
window.HTMLMediaElement && (window.HTMLMediaElement.prototype.play = () => Promise.resolve());
vm.createContext(ctx);
vm.runInContext(`let _glVP = null; let _glTS = null; const _glPv = {};\n${fn('_glViewerPreview')}\n${fn('_glViewerPreviewClose')}\nthis.open = _glViewerPreview; this.close = _glViewerPreviewClose; this.state = () => _glVP;`, ctx);
document.getElementById('opener').focus();
ctx.open(stream);
const vp = document.getElementById('glvp');
assert.ok(vp && vp.getAttribute('role') === 'dialog' && vp.getAttribute('aria-modal') === 'true', 'a full-screen dialog');
assert.ok(document.body.classList.contains('bc-previewing'), 'the page under it knows (no bar over it)');
assert.ok(vp.querySelector('.glvp-player .glvp-video') && !vp.querySelector('.glvp-video.is-mirror'), 'the picture as viewers get it, not mirrored');
assert.ok(vp.querySelector('.glvp-live') && vp.querySelector('.glvp-controls') && vp.querySelector('.glvp-q'), "the player's badges and control bar");
assert.strictEqual(vp.querySelector('.glvp-who b').textContent, 'Walking around town', 'the title as viewers read it');
assert.strictEqual(vp.querySelector('.glvp-who span').textContent, 'Goosely', 'the display name');
assert.ok(vp.querySelector('.glvp-chat .glvp-chat-in'), 'the chat beside or under it');
assert.ok(/OpenVibe\.Live\/@goosely\/irl/.test(vp.querySelector('.glvp-where').textContent), 'where viewers find it');
assert.deepStrictEqual([...vp.querySelectorAll('.glvp-tab')].map((t) => [t.dataset.v, t.getAttribute('aria-selected')]), [['viewer', 'true'], ['studio', 'false']]);
vp.querySelector('.glvp-tab[data-v="studio"]').dispatchEvent(new window.Event('click'));
assert.deepStrictEqual(calls, ['studio'], 'Your studio opens the studio rehearsal');
assert.ok(!document.getElementById('glvp') && !ctx.state(), 'and the Preview closes for it');
ctx.open(stream);
document.querySelector('.glvp-go').dispatchEvent(new window.Event('click'));
assert.deepStrictEqual(calls, ['studio', 'golive'], 'Go Live goes live');
assert.ok(!document.getElementById('glvp') && !document.body.classList.contains('bc-previewing'), 'closed, the page is itself again');

// The layout follows the viewer page: a column upright, the chat at the side sideways and on a wide screen; above the bars.
assert.match(css, /\.glvp \{[^}]*position: fixed; inset: 0; z-index: 10100;[^}]*grid-template-columns: minmax\(0, 1fr\);/);
assert.match(css, /@media \(orientation: landscape\) and \(max-height: 520px\), \(min-width: 900px\) \{\s*\.glvp-page \{ display: grid; grid-template-columns: minmax\(0, 1fr\) min\(340px, 34%\); \}/);
assert.match(css, /\.glvp-video \{[^}]*object-fit: contain;/, 'the whole picture there too');
console.log('go live: the whole picture, no bar over typing, sideways in two columns, a full-screen Preview of the viewer page');
