'use strict';
// "My gf's phone got so hot" (the owner, 12-14, of a phone streaming from the studio). A trace of the studio while live
// (agents/tools/live-phone-harness/heat.js) found it repainting the whole page every frame for the whole stream: two
// @keyframes named bcs-pulse, and the later box-shadow one (a ring spinner's) won over the live dot's opacity pulse.
// 122 paints and 67 style passes a second; the main thread busy 243 ms of every second. Also: a second, hidden copy of
// the camera playing for the light watch, a whole frame read every second (the light watch, and a frame grab on every
// computer), the encoder's stats every second, and the Go Live page's preview kept in step under the studio.
// After: 9 paints, 13 style passes, 76 ms a second, one camera video, 0.4 frame reads a second.
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');

// ── No keyframes name means two different things anywhere in Live's stylesheets ──
function cssFiles(dir) {
    const out = [];
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        const p = path.join(dir, e.name);
        if (e.isDirectory()) out.push(...cssFiles(p));
        else if (e.name.endsWith('.css') && !e.name.endsWith('.core.css')) out.push(p);   // .core.css is generated from style.css
    }
    return out;
}
const defs = new Map();
for (const f of cssFiles(path.join(root, 'public', 'css'))) {
    const s = fs.readFileSync(f, 'utf8');
    const re = /@keyframes\s+([\w-]+)\s*\{((?:[^{}]|\{[^{}]*\})*)\}/g;
    let m;
    while ((m = re.exec(s))) {
        const props = [...new Set((m[2].match(/[a-z-]+(?=\s*:)/g) || []))].sort().join(',');
        const at = `${path.relative(root, f)}:${s.slice(0, m.index).split('\n').length}`;
        if (!defs.has(m[1])) defs.set(m[1], []);
        defs.get(m[1]).push({ props, at });
    }
}
for (const [name, list] of defs) {
    const kinds = new Set(list.map((d) => d.props));
    assert.ok(kinds.size === 1, `@keyframes ${name} means one thing (the later one wins everywhere): ${list.map((d) => `${d.at} [${d.props}]`).join(' vs ')}`);
}

// ── The studio's endless animations move only what the GPU moves without the page ──
const bcss = read('public/css/features/broadcast.css');
const cheap = new Set(['transform', 'opacity', 'scale', 'translate', 'rotate']);
const endless = [...bcss.matchAll(/\.(bcs-[\w-]+)[^{]*\{[^}]*animation:\s*([\w-]+)[^;]*infinite/g)].map((m) => [m[1], m[2]]);
assert.ok(endless.length >= 2, `the studio's endless animations were found (${endless.length})`);
for (const [cls, name] of endless) {
    const d = defs.get(name);
    assert.ok(d, `@keyframes ${name} (.${cls}) is defined`);
    const props = d[0].props.split(',').filter(Boolean);
    assert.ok(props.every((p) => cheap.has(p)), `.${cls} animates only transform/opacity, never a repaint for the whole stream (${name}: ${props})`);
}
assert.ok(/\.bcs-live-dot \{[^}]*animation: bcs-pulse/.test(bcss) && /@keyframes bcs-pulse \{ 50% \{ opacity: 0\.35; \} \}/.test(bcss), 'the live dot pulses its opacity');

// ── The light watch reads the preview on screen, every 2.5 s ──
const bjs = read('public/js/broadcast.js');
assert.ok(/const BC_LIGHT_READ = \{ everyMs: 2500, holdMs: 5000 \};/.test(bjs), 'the light watch reads every 2.5 s, a change held 5 s');
assert.ok(/OVCapture\.light\(source, async \(d\) => \{[\s\S]*?\}, BC_LIGHT_READ\);/.test(bjs), 'it passes its pace to OVCapture.light');
assert.ok(/const source = _bcLightPreview\(track\) \|\| stream;/.test(bjs), "the studio's own preview is read when it shows this camera");
const pv = bjs.slice(bjs.indexOf('function _bcLightPreview('), bjs.indexOf('function _bcLightPreview(') + 600);
assert.ok(/pv\.paused/.test(pv) && /getVideoTracks\(\)\[0\] !== track/.test(pv) && /offsetParent === null/.test(pv), 'only a preview that plays, shows this camera and is on screen');
// The encoder's stats every other second; nothing while the tab is hidden.
const tick = bjs.slice(bjs.indexOf('function _bcFreezeTick('), bjs.indexOf('function _bcFreezeWatch('));
assert.ok(/if \(document\.hidden\) return;/.test(tick), 'no stats while the tab is hidden');
assert.ok(/ss\._fzTicks % 2/.test(tick), "the encoder's stats every other tick");

// ── The track watchdog counts frames on every device; a frame grab is the fallback ──
const st = read('public/js/broadcast-state.js');
const ka = st.slice(st.indexOf('function startTrackKeepalive('), st.indexOf('function stopTrackKeepalive('));
assert.ok(/const count = videoTrack\.enabled \? _trackFrameCount\(videoTrack\) : null;\n\s*if \(count != null\) \{/.test(ka), 'the frame count first, on every device');
assert.ok(ka.indexOf('_trackFrameCount(videoTrack)') < ka.indexOf('capture.grabFrame()'), 'the grab only when there is no count');

// ── The Go Live page's preview is not kept in step under the studio ──
const ws = read('public/js/broadcast-workspace.js');
assert.ok(/_glPv\.timer = setInterval\(\(\) => \{\s*\/\/[^\n]*\n\s*if \(document\.body\.classList\.contains\('bc-studio-on'\) \|\| document\.hidden\) return;/.test(ws), 'the preview watch waits under the studio');

console.log('studio-battery: one meaning per keyframes name, the studio animates only on the GPU, one camera video, frames read every 2.5 s');
