'use strict';
// 12-11 (the owner: "any other browser compatibility issues … maximized compatibility"): after an Android browser
// without speechSynthesis ended seven go-lives, a sweep found more parts some browsers lack called bare. Copy buttons did
// nothing without the Clipboard API (an app's built-in browser, an old WebView); the Messages switch threw in iPhone
// Safari tabs (no Notification); going live in Instagram's browser said "a problem on our page"; long read-aloud
// messages were cut by Chrome and a missing end stalled the queue. This keeps each fixed.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const js = (f) => fs.readFileSync(path.join(__dirname, '..', 'public', 'js', f), 'utf8');
const pick = (src, name) => { const m = new RegExp(`function ${name}\\([^)]*\\) \\{[\\s\\S]*?\\n\\}`).exec(src); assert.ok(m, name); return m[0]; };

(async () => {
    // Copy: no Clipboard API → the copy command; a refused one → the copy command; nothing works → false and words.
    const app = js('app.js');
    const run = (nav, exec) => {
        const toasts = [];
        const box = { value: '', style: {}, setAttribute() {}, select() {}, remove() {} };
        const sb = { window: { isSecureContext: true }, navigator: nav, document: { createElement: () => box, body: { appendChild() {} }, execCommand: exec }, toast: (m, t) => toasts.push(`${t}:${m}`), Promise };
        vm.createContext(sb);
        vm.runInContext(`${pick(app, 'copyWords')}\nthis.copyWords = copyWords;`, sb);
        return { copyWords: sb.copyWords, toasts };
    };
    {
        const { copyWords, toasts } = run({}, () => true);
        assert.strictEqual(await copyWords('abc', 'Copied!'), true, 'no Clipboard API: the copy command');
        assert.deepStrictEqual(toasts, ['success:Copied!']);
    }
    {
        const { copyWords } = run({ clipboard: { writeText: () => Promise.reject(new Error('NotAllowedError')) } }, () => true);
        assert.strictEqual(await copyWords('abc'), true, 'a refused Clipboard API: the copy command');
    }
    {
        const { copyWords, toasts } = run({}, () => false);
        assert.strictEqual(await copyWords('abc', 'IP copied'), false);
        assert.match(toasts[0], /^error:Copy did not work in this browser/, 'a failed copy never says "copied"');
    }
    // The files whose copy buttons called the Clipboard API bare (12-11) go through copyWords now. (Every file's guards
    // are checked by openvibe-shared's scripts/browser-compat.js in CI.)
    const fixed = ['app-channel.js', 'app-docs.js', 'broadcast-workspace.js', 'broadcast.js', 'chat-shared.js', 'chat.js', 'dashboard.js', 'pastes.js'];
    const bare = fixed.flatMap((f) => js(f).split('\n').map((l, i) => (/navigator\.clipboard\.writeText\(/.test(l) ? `${f}:${i + 1}` : null)).filter(Boolean));
    assert.deepStrictEqual(bare, [], `copy buttons go through copyWords: ${bare.join(' ')}`);

    // Messages: desktop notifications only where the browser has them.
    const msg = js('messenger.js');
    assert.ok(/settings\.desktopNotifs && typeof Notification === 'function' && Notification\.permission === 'granted'/.test(msg), 'an incoming message on a browser without Notification');
    assert.ok(/if \(typeof Notification !== 'function'\) \{[\s\S]{0,400}e\.target\.checked = false;/.test(msg), 'the switch says so and turns back off');

    // Going live in an app's built-in browser: words that say what to do.
    const bc = js('broadcast.js');
    const words = (nav, compat) => {
        const sb = { window: compat ? { OVCompat: compat } : {}, navigator: nav };
        if (compat) sb.OVCompat = compat;
        vm.createContext(sb);
        vm.runInContext(`${pick(bc, '_goLiveErrorWords')}\nthis.f = _goLiveErrorWords;`, sb);
        return sb.f;
    };
    assert.match(words({}, { inApp: () => 'Instagram' })({ name: 'TypeError', message: "Cannot read properties of undefined (reading 'getUserMedia')" }),
        /Instagram's built-in browser can't use your camera or microphone\. Open openvibe\.live in Chrome or Safari/);
    assert.match(words({})({ name: 'NotSupportedError', message: 'x' }), /This browser can't use a camera or microphone/);
    assert.match(words({ mediaDevices: { getUserMedia() {} } })({ name: 'NotAllowedError' }), /blocked the camera/, 'the other words are unchanged');
    const dev = js('broadcast-devices.js');
    assert.ok(/function _getUserMediaWithTimeout[\s\S]{0,300}if \(!\(navigator\.mediaDevices && typeof navigator\.mediaDevices\.getUserMedia === 'function'\)\)/.test(dev), 'the camera request checks for the camera API first');

    // Read-aloud: the shared engine where the navbar has loaded it; the old path cannot stall the queue.
    assert.ok(/OVCompat\.speech\.speak\(cleanText/.test(js('chat.js')), 'chat read-aloud through the shared engine');
    assert.ok(/OVCompat\.speech\.speak\(text/.test(bc) && /const stall = setTimeout\(/.test(bc), 'broadcast read-aloud: the shared engine, else a stall guard');
    console.log('browser-optional-parts: copy, notifications, the camera and read-aloud work or say why on every browser');
})().catch((e) => { console.error(e); process.exit(1); });
