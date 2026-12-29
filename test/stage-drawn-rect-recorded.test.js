/**
 * The stage hears the same drawn-video rect from a recording as from live (plan card 84 GAMES-01, 12-23).
 *
 * A robot's stage lays its play area on the picture as drawn (public/js/bot-embed.js listen(): ov-bot-video { rect }).
 * The channel page plays live in the <video> (WebRTC, HLS, FLV) or, for a JSMPEG stream, on #video-canvas; a viewer who
 * rewinds watches the recording in the <video> (stream-player.js switchToDVR), and "Go live" goes back (jumpToLive).
 * With the same synthetic stream and player box, live and recorded must give the stage the same rect: a JSMPEG stream
 * used to say nothing while live, and only got a rect once the viewer rewound.
 *
 *   node test/stage-drawn-rect-recorded.test.js
 */
'use strict';
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const BotEmbed = require('../public/js/bot-embed.js');

const SIM = { enabled: true, robot_id: 'rob_sim123', url: 'https://openvibe.bot/panel/rob_sim123/embed', controls_mode: 'overlay' };

let failures = 0;
async function check(name, fn) {
    try { await fn(); console.log(`  ✓ ${name}`); } catch (e) { failures += 1; console.log(`  ✗ ${name}\n    ${e.stack}`); }
}

const R = (left, top, width, height) => ({ left, top, width, height });

/**
 * The channel's player as stream-player.js leaves it: one <video id="video-element"> and one <canvas id="video-canvas">,
 * in a box of the given size, both with the page's object-fit (contain, or cover for a phone-shaped stream: channel.css
 * .is-tall). Each mode is what the player's own functions set on the two elements.
 */
function player({ box, natW, natH, fit = 'contain' }) {
    const videoHandlers = {};
    const video = {
        videoWidth: 0, videoHeight: 0, style: { display: '' }, fit,
        addEventListener: (t, f) => { videoHandlers[t] = f; },
        removeEventListener: (t) => { delete videoHandlers[t]; },
        getBoundingClientRect: () => (video.style.display === 'none' ? R(0, 0, 0, 0) : box),
    };
    const attrs = new Set();
    const canvas = {
        width: 300, height: 150, style: { display: '' }, fit,   // the browser's empty canvas until a decoder sizes it
        hasAttribute: (n) => attrs.has(n),
        getBoundingClientRect: () => (canvas.style.display === 'none' ? R(0, 0, 0, 0) : box),
    };
    const observers = [];
    class FakeMO {
        constructor(cb) { this.cb = cb; this.on = false; observers.push(this); }
        observe(target) { this.target = target; this.on = true; }
        disconnect() { this.on = false; }
    }
    const mutate = () => { for (const o of observers) if (o.on && o.target === canvas) o.cb([]); };
    const timers = [];
    const winHandlers = {};
    const win = {
        MutationObserver: FakeMO,
        addEventListener: (t, f) => { winHandlers[t] = f; }, removeEventListener: () => {},
        setInterval: (f) => { timers.push(f); return 1; }, clearInterval: () => {},
        getComputedStyle: (el) => ({ objectFit: el.fit }),
    };
    const sent = [];
    const frame = {
        contentWindow: { postMessage: (m, origin) => sent.push([m, origin]) },
        style: {}, closest: () => null, addEventListener: () => {}, removeEventListener: () => {},
        getBoundingClientRect: () => box,
    };
    const modes = {
        // WebRTC/HLS/FLV live, and every recording: the stream's picture in the <video>.
        videoLive() {
            canvas.style.display = 'none';
            video.style.display = 'block';
            video.videoWidth = natW; video.videoHeight = natH;
            if (videoHandlers.loadedmetadata) videoHandlers.loadedmetadata();
        },
        // startJSMPEG: the canvas shown at once, sized by the decoder at the stream's first header; the <video> hidden, empty.
        jsmpegLive({ sized = true } = {}) {
            video.style.display = 'none';
            video.videoWidth = 0; video.videoHeight = 0;
            canvas.style.display = 'block'; mutate();
            if (sized) { canvas.width = natW; canvas.height = natH; attrs.add('width'); attrs.add('height'); mutate(); }
        },
        // switchToDVR: a JSMPEG canvas hidden, the <video> shown, and the recording's metadata arrives.
        recorded() {
            if (canvas.style.display !== 'none') { canvas.style.display = 'none'; mutate(); }
            video.style.display = 'block';
            video.videoWidth = 0; video.videoHeight = 0;       // srcObject let go, the recording not loaded yet
            for (const t of timers) t();
            video.videoWidth = natW; video.videoHeight = natH;
            if (videoHandlers.loadedmetadata) videoHandlers.loadedmetadata();
        },
        // jumpToLive for JSMPEG: the <video> emptied and hidden, the canvas shown again.
        backToJsmpeg() {
            video.videoWidth = 0; video.videoHeight = 0; video.style.display = 'none';
            canvas.style.display = 'block'; mutate();
        },
    };
    const listen = () => BotEmbed.listen({
        frame, botEmbed: SIM, win, requestTicket: async () => ({}),
        video: () => video, canvas: () => canvas,
    });
    const shapes = () => sent.filter(([m]) => m.type === 'ov-bot-video').map(([m, o]) => ({ width: m.width, height: m.height, rect: m.rect || null, robot: m.robot_id, origin: o }));
    const last = () => shapes().pop() || null;
    return { video, canvas, modes, listen, shapes, last, timers, observers, winHandlers };
}

(async () => {
    console.log('stage drawn-video rect, live and recorded');

    // A 16:9 stream in a 1280x800 player on a PC: letterboxed, 40 px above and below.
    const WIDE = { box: R(0, 0, 1280, 800), natW: 1920, natH: 1080 };
    const WIDE_RECT = { x: 0, y: 40, w: 1280, h: 720 };
    // A 4:3 robot camera in a 390x219 player on a phone: pillarboxed at the sides.
    const PHONE = { box: R(0, 0, 390, 219), natW: 640, natH: 480 };
    const PHONE_RECT = { x: 49, y: 0, w: 292, h: 219 };
    // A 9:16 phone stream filling a 390x693 portrait player (channel.css .is-tall: cover).
    const TALL = { box: R(0, 0, 390, 693), natW: 1080, natH: 1920, fit: 'cover' };
    const TALL_RECT = { x: 0, y: 0, w: 390, h: 693 };

    // What a stage frame opened in each state hears (a fresh listener each time, so no earlier message stands in for it).
    const heard = (geo, steps) => {
        const p = player(geo);
        const stop = p.listen();
        for (const step of steps) p.modes[step]();
        const out = p.last();
        stop();
        return out;
    };
    const GEOS = [[WIDE, WIDE_RECT], [PHONE, PHONE_RECT], [TALL, TALL_RECT]];

    await check('a <video> stream (WebRTC, HLS): the recording gives the same rect as live', async () => {
        for (const [geo, want] of GEOS) {
            const live = heard(geo, ['videoLive']);
            assert.deepStrictEqual(live, { width: geo.natW, height: geo.natH, rect: want, robot: 'rob_sim123', origin: 'https://openvibe.bot' }, `live ${geo.natW}x${geo.natH}`);
            assert.deepStrictEqual(heard(geo, ['videoLive', 'recorded']), live, `recorded ${geo.natW}x${geo.natH}`);
        }
    });

    await check('a JSMPEG stream: live on the canvas gives the stage the same rect the recording does', async () => {
        for (const [geo, want] of GEOS) {
            const live = heard(geo, ['jsmpegLive']);
            assert.deepStrictEqual(live, { width: geo.natW, height: geo.natH, rect: want, robot: 'rob_sim123', origin: 'https://openvibe.bot' }, `live ${geo.natW}x${geo.natH}`);
            // The frame opened while the viewer watches the recording (the canvas sized, but hidden).
            const p = player(geo);
            p.modes.jsmpegLive(); p.modes.recorded();
            const stop = p.listen();
            assert.deepStrictEqual(p.shapes(), [live], `recorded ${geo.natW}x${geo.natH}`);
            stop();
            // And opened after "Go live" took the viewer back to the canvas.
            const q = player(geo);
            q.modes.jsmpegLive(); q.modes.recorded(); q.modes.backToJsmpeg();
            const stopQ = q.listen();
            assert.deepStrictEqual(q.shapes(), [live], `back to live ${geo.natW}x${geo.natH}`);
            stopQ();
        }
    });

    await check('the rewind and the way back say nothing new when the picture is drawn the same', async () => {
        const p = player(WIDE);
        const stop = p.listen();
        p.modes.jsmpegLive();
        p.modes.recorded();
        p.modes.backToJsmpeg();
        for (const t of p.timers) t();
        assert.strictEqual(p.shapes().length, 1, 'one message for one drawn rect');
        stop();
    });

    await check('a resized window moves the live canvas\'s rect at once, as it does the recording\'s', async () => {
        const box = R(0, 0, 1280, 800);
        const p = player({ box, natW: 1920, natH: 1080 });
        const stop = p.listen();
        p.modes.jsmpegLive();
        box.width = 390; box.height = 220;
        p.winHandlers.resize();
        const live = p.last();
        assert.deepStrictEqual(live.rect, { x: 0, y: 0, w: 390, h: 219 });
        p.modes.recorded();
        assert.deepStrictEqual(p.last(), live);
        stop();
    });

    await check('a canvas no decoder has sized yet (the browser\'s empty 300x150) tells the stage nothing', async () => {
        const p = player(WIDE);
        const stop = p.listen();
        p.modes.jsmpegLive({ sized: false });
        for (const t of p.timers) t();
        assert.strictEqual(p.shapes().length, 0);
        stop();
    });

    await check('stop() lets go of the canvas', async () => {
        const p = player(WIDE);
        const stop = p.listen();
        p.modes.jsmpegLive();
        stop();
        assert.ok(p.observers.length > 0 && p.observers.every((o) => !o.on), 'no observer left on the canvas');
    });

    await check('shownPicture: the <video> with a picture, else the shown and sized canvas (the choice player-shape.js makes)', async () => {
        const v = { videoWidth: 0, videoHeight: 0, style: {} };
        const sized = { width: 1920, height: 1080, style: { display: 'block' }, hasAttribute: () => true };
        assert.strictEqual(BotEmbed.shownPicture(v, sized), sized);
        assert.strictEqual(BotEmbed.shownPicture({ ...v, videoWidth: 1280 }, sized).videoWidth, 1280, 'a picture in the video wins');
        assert.strictEqual(BotEmbed.shownPicture(v, { ...sized, style: { display: 'none' } }), v, 'a hidden canvas is not the picture');
        assert.strictEqual(BotEmbed.shownPicture(v, { ...sized, hasAttribute: () => false }), v, 'nor an unsized one');
        assert.strictEqual(BotEmbed.shownPicture(null, null), null);
    });

    await check('the channel page hands the stage its JSMPEG canvas beside its video', async () => {
        const src = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'app-channel.js'), 'utf8');
        const call = src.slice(src.indexOf('_botEmbedStop = BotEmbed.listen({'));
        const body = call.slice(0, call.indexOf('onIdle:'));
        assert.match(body, /video: \(\) => document\.querySelector\('#video-container video'\)/);
        assert.match(body, /canvas: \(\) => document\.getElementById\('video-canvas'\)/);
        const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'fragments', 'channel.html'), 'utf8');
        assert.match(html, /id="video-container"[\s\S]*<canvas id="video-canvas"><\/canvas>[\s\S]*<video id="video-element"/, 'the canvas is the player\'s');
    });

    if (failures) { console.log(`\n${failures} failed`); process.exit(1); }
    console.log('\nall passed');
})();
