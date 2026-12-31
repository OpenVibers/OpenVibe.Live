#!/usr/bin/env node
'use strict';
/*
 * The playback rig's WebRTC rows (docs/player-controls.md, "The playback rig for WebRTC"), local only:
 *
 *   node scripts/playback-rig-webrtc.js [off|on|both] [start,sound,muted,drop,freeze,quality,pip,fullscreen,volume] [rounds]
 *
 * In a network of its own with loopback only (`unshare -rn`: nothing in it can reach production, or anything): Live
 * from this checkout with its own mediasoup (MEDIASOUP_WORKER_BIN, else mediasoup's own) and a throwaway PGlite
 * database in a fresh temporary directory, LIVE_SHARED_PLAYER as asked, one streamer with a WebRTC slot, a WHIP
 * publisher (a tab of a real Chrome with its fake camera and microphone, 1280x720) and the real channel page in a
 * second tab of the same Chrome on a virtual display (Xvfb), driven over raw DevTools as the tools playback rig does
 * (rig2.js: a hidden tab is only real that way). One JSON line per run, then the table. The picture moves when frames
 * are decoded and, in view, shown (a MediaStream's currentTime runs on without any).
 *
 *   start       page open to a moving picture          sound, muted  hidden 25 s, shown: to a moving picture
 *   drop        5 s with no network for the viewer (its UDP dropped by nft, its HTTP and sockets offline)
 *   freeze      hidden, frozen 20 s, shown              quality       the camera goes 4:3, then 16:9 again
 *   pip         picture in picture and back             fullscreen    the row's full screen, the row in it, and back
 *   volume      mute, unmute, 30 % on the slider, kept after a reload
 *   weak        (asked by name) chat busy, pictures drawn a second at full speed, then at 6x CPU slowdown before and after
 *               the page made room, and how many keyframe asks, new transports and new sessions the player made meanwhile
 *
 * OV_RIG_LOG=1 adds the page's last 40 player lines to each JSON line (and, in a freeze, when the rig woke and showed it).
 * OV_RIG_PAGE=embed opens the player other sites embed (/embed/rigcam), popout the popout (/@rigcam/popout), instead of
 * the channel page: the same rows for them (the switch is never on in either, so `off` is enough).
 */
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync, execFileSync } = require('node:child_process');

const ROOT = path.join(__dirname, '..');
const ALL = 'start,sound,muted,drop,freeze,quality,pip,fullscreen,volume';
const [MODE = 'both', WHICH = ALL, ROUNDS = '2'] = process.argv.slice(2).filter((a) => a !== '--seed');
const KEY = process.env.OV_RIG_KEY || crypto.randomBytes(16).toString('hex'), PORT = 3977, BASE = `http://127.0.0.1:${PORT}`, CDP = 9471;
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const PAGE = { embed: '/embed/rigcam', popout: '/@rigcam/popout' }[process.env.OV_RIG_PAGE] || '/@rigcam';

if (process.argv.includes('--seed')) {   // in the namespace, before Live starts: the streamer and its slot
    const db = require('../server/db/database');
    return void (async () => {
        await db.initDb({ script: true });
        await db.createUser({ username: 'rigcam', display_name: 'Rig cam', stream_key: KEY });
        const { id } = await db.get("SELECT id FROM users WHERE username = 'rigcam'");
        await db.run("UPDATE users SET role = 'streamer' WHERE id = ?", [id]);
        await db.createManagedStream({ user_id: id, slug: 'cam', title: 'Playback rig (local)', protocol: 'webrtc', stream_key: KEY });
        await db.close();
        process.exit(0);
    })().catch((e) => { console.error(e); process.exit(1); });
}

if (process.env.OV_RIG_NS !== '1') {   // outside: one namespace per switch setting, one after the other (one browser)
    const rows = [];
    for (const mode of MODE === 'both' ? ['off', 'on'] : [MODE]) {
        const r = spawnSync('unshare', ['-rn', process.execPath, __filename, mode, WHICH, ROUNDS], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'],
            env: { ...process.env, OV_RIG_NS: '1', OV_RIG_UID: String(process.getuid()), OV_RIG_GID: String(process.getgid()) } });
        for (const l of String(r.stdout || '').split('\n').filter((x) => x.startsWith('{'))) { console.log(l); rows.push(JSON.parse(l)); }
        if (r.status) { console.error(`playback-rig-webrtc: ${mode} ended ${r.status}${r.error ? ' ' + r.error.message : ''}`); process.exitCode = r.status; }
    }
    const s = (x) => (x && x.s >= 0 ? `${x.s} s` : 'no');
    const said = {
        start: (o) => `${o.start} s`, sound: (o) => `${o.whileHidden.moving ? 'played' : 'stopped'} hidden, ${s(o.back)}`, drop: (o) => s(o.back), freeze: (o) => s(o.back),
        quality: (o) => `${s(o.down)}, ${s(o.back)}${o.downRow && o.backRow ? '' : ', row lost'}`,
        pip: (o) => (o.inPip && o.whilePip.moving && o.back.s >= 0 && o.rowBack ? 'plays, back' : 'NO'),
        fullscreen: (o) => (o.full && o.whileFull.moving && o.muteInFull && o.back.s >= 0 ? `plays, row in it, back` : 'NO'),
        weak: (o) => `${o.keeps}/s; 6x: ${o.before}/s, then ${o.after}/s, room ${o.room ? 'made' : 'none'}, ${o.recoveries} recoveries${o.chat ? '' : ', no chat'}`,
        volume: (o) => (o.muted.muted && !o.unmuted.muted && o.at30.vol === 0.3 && o.kept.vol === 0.3 && o.kept.moving ? 'muted, unmuted, 30 %, kept' : 'NO'),
    };
    said.muted = said.sound;
    console.log(`\n| Scenario${PAGE === '/@rigcam' ? '' : ` (${PAGE})`} | Switch off | Switch on | Row on |\n| --- | --- | --- | --- |`);
    for (const scn of WHICH.split(',')) {
        const cell = (mode) => rows.filter((o) => o.mode === mode && o.scn === scn).map((o) => (o.error ? 'error' : said[scn](o))).join('; ') || '—';
        const on = rows.find((o) => o.mode === 'on' && o.scn === scn && o.first);
        console.log(`| ${scn} | ${cell('off')} | ${cell('on')} | ${on ? (on.first.row === 'shared' ? 'shared' : "Live's own") : '—'} |`);
    }
    return;
}

// ── Inside the namespace ──
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), `ov-webrtc-rig-${MODE}-`));
const kids = [];
const start = (cmd, args, env, out) => {
    const fd = out ? fs.openSync(path.join(TMP, out), 'w') : 'ignore';
    const ch = spawn(cmd, args, { env: { ...process.env, ...env }, stdio: ['ignore', fd, fd], cwd: TMP });
    kids.push(ch);
    return ch;
};
function conn(url) {
    return new Promise((ok, no) => {
        const ws = new WebSocket(url);
        let id = 0; const pend = {}, handlers = [];
        ws.onmessage = (m) => { const d = JSON.parse(m.data); if (d.id && pend[d.id]) { pend[d.id](d); delete pend[d.id]; } else if (d.method) handlers.forEach((h) => h(d)); };
        ws.onerror = no;
        ws.onopen = () => ok({ ws, on: (h) => handlers.push(h), send: (method, params = {}) => new Promise((r) => { const i = ++id; pend[i] = r; ws.send(JSON.stringify({ id: i, method, params })); }) });
    });
}
const evalIn = async (p, expression, userGesture = false) => {
    const r = await p.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true, userGesture });
    return r.result && r.result.result ? r.result.result.value : { evalError: JSON.stringify(r.result || r.error).slice(0, 300) };
};

async function up() {
    execFileSync('ip', ['link', 'set', 'lo', 'up']);
    const display = [93, 94, 95, 96, 97, 98, 99].map((n) => `:${n}`).find((d) => !fs.existsSync(`/tmp/.X11-unix/X${d.slice(1)}`));
    start('Xvfb', [display, '-screen', '0', '1600x1000x24', '-nolisten', 'tcp']);
    const env = { NODE_ENV: 'development', DATA_DIR: path.join(TMP, 'data') };
    execFileSync(process.execPath, [__filename, '--seed'], { env: { ...process.env, ...env, OV_RIG_KEY: KEY }, stdio: 'ignore' });   // this run's stream key
    const worker = process.env.MEDIASOUP_WORKER_BIN || require('mediasoup').workerBin;
    if (!fs.existsSync(worker)) throw new Error(`no mediasoup worker at ${worker}: set MEDIASOUP_WORKER_BIN`);
    start(process.execPath, [path.join(ROOT, 'server/index.js')], { ...env, PORT: String(PORT), HOST: '127.0.0.1', BASE_URL: BASE, WEBRTC_PUBLIC_URL: BASE,
        LIVE_SHARED_PLAYER: MODE, MEDIASOUP_WORKER_BIN: worker, MEDIASOUP_ANNOUNCED_IP: '127.0.0.1', MEDIASOUP_LISTEN_IP: '127.0.0.1' }, 'live.log');
    for (let i = 0, ok = false; i < 120 && !ok; i++) {
        await wait(500);
        try { const r = await (await fetch(BASE + '/api/ready')).json(); ok = r.ready && r.checks.sfu.status === 'ok'; } catch { /* not up yet */ }
    }
    // Chrome as the person who ran this, in a user namespace of its own: in here the rig is root, and Chrome's sandbox refuses root.
    const chrome = require('openvibe-shared/browser-harness').findChrome();
    start('unshare', ['--user', `--map-user=${process.env.OV_RIG_UID}`, `--map-group=${process.env.OV_RIG_GID}`, '--', chrome, `--remote-debugging-port=${CDP}`,
        `--user-data-dir=${path.join(TMP, 'profile')}`, '--no-first-run', '--no-default-browser-check', '--autoplay-policy=no-user-gesture-required',
        '--window-size=1300,860', '--disable-backgrounding-occluded-windows', '--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream',
        '--allow-loopback-in-peer-connection', 'about:blank'], { DISPLAY: display });
    let ver = null;
    for (let i = 0; i < 60 && !ver; i++) { await wait(250); try { ver = await (await fetch(`http://127.0.0.1:${CDP}/json/version`)).json(); } catch { /* not up yet */ } }
    return conn(ver.webSocketDebuggerUrl);
}
async function tab(br) {
    const id = (await br.send('Target.createTarget', { url: 'about:blank' })).result.targetId;
    const p = await conn((await (await fetch(`http://127.0.0.1:${CDP}/json/list`)).json()).find((x) => x.id === id).webSocketDebuggerUrl);
    p.id = id; p.errors = [];
    p.log = [];
    p.on((ev) => { if (process.env.OV_RIG_LOG && ev.method === 'Runtime.consoleAPICalled') { const t = (ev.params.args || []).map((a) => a.value).join(' '); if (/^\[(Player|PlaybackLife|ViewerHealth)/.test(t)) p.log.push(`${Date.now() % 100000} ${t.slice(0, 160)}`); } });
    p.recoveries = 0;   // keyframe asks, new transports and new sessions, as the player says them
    p.on((ev) => { if (ev.method === 'Runtime.consoleAPICalled' && /asking for a keyframe|restarting the receive transport|rebuilding the viewer session/.test((ev.params.args || []).map((a) => a.value).join(' '))) p.recoveries++; });
    p.on((ev) => { if (ev.method === 'Runtime.exceptionThrown') p.errors.push(String((ev.params.exceptionDetails.exception || {}).description || ev.params.exceptionDetails.text).slice(0, 200)); });
    await p.send('Runtime.enable'); await p.send('Page.enable'); await p.send('Network.enable');
    return p;
}

const PUBLISH = `(async () => {
    const media = await navigator.mediaDevices.getUserMedia({ video: { width: 1280, height: 720, frameRate: 30 }, audio: true });
    const pc = new RTCPeerConnection();
    for (const t of media.getTracks()) pc.addTransceiver(t, { direction: 'sendonly' });
    await pc.setLocalDescription(await pc.createOffer());
    await new Promise((r) => { pc.onicegatheringstatechange = () => pc.iceGatheringState === 'complete' && r(); setTimeout(r, 2000); });
    const res = await fetch('/whip/${KEY}', { method: 'POST', headers: { 'content-type': 'application/sdp' }, body: pc.localDescription.sdp });
    if (!res.ok) return 'whip ' + res.status;
    await pc.setRemoteDescription({ type: 'answer', sdp: await res.text() });
    window.__pc = pc; window.__media = media;
    for (let i = 0; i < 50 && pc.connectionState !== 'connected'; i++) await new Promise((r) => setTimeout(r, 200));
    if (pc.connectionState !== 'connected') return pc.connectionState;
    let pair = null; const local = {};
    (await pc.getStats()).forEach((r) => { if (r.type === 'candidate-pair' && r.nominated && r.state === 'succeeded') pair = r; if (r.type === 'local-candidate') local[r.id] = r; });
    return pair && local[pair.localCandidateId] ? local[pair.localCandidateId].port : 'no port';
})()`;
const PROBE = `(async () => {
    const v = document.getElementById('video-element'); if (!v) return { moving: false };
    const q0 = v.getVideoPlaybackQuality().totalVideoFrames; let shown = 0, on = true;
    const tick = () => { if (on) { shown++; v.requestVideoFrameCallback(tick); } };
    v.requestVideoFrameCallback(tick);
    await new Promise((r) => setTimeout(r, 1200)); on = false;
    const decoded = v.getVideoPlaybackQuality().totalVideoFrames - q0;
    return { moving: decoded >= 6 && (document.visibilityState !== 'visible' || shown >= 6), decoded, shown, muted: v.muted, vol: Math.round(v.volume * 100) / 100,
        w: v.videoWidth, h: v.videoHeight, row: document.getElementById('video-container').classList.contains('ov-shared-row') ? 'shared' : 'own' };
})()`;
// Pictures that reach the screen a second, over ms.
const DRAWN = (ms) => `(async () => { const v = document.getElementById('video-element'); if (!v) return null; let n = 0, on = true;
    const tick = () => { if (on) { n++; v.requestVideoFrameCallback(tick); } }; v.requestVideoFrameCallback(tick);
    await new Promise((r) => setTimeout(r, ${ms})); on = false; return Math.round(n / ${ms / 10000}) / 10; })()`;
// A busy chat: ten new lines a second, each with its entrance (the rig runs no OpenVibe.Chat).
const CHAT_BUSY = `(() => { const box = document.querySelector('.chat-messages'); if (!box) return false; let i = 0;
    setInterval(() => { const d = document.createElement('div'); d.className = 'chat-msg chat-msg-new'; d.textContent = 'anon: line ' + (++i);
        box.appendChild(d); if (box.children.length > 200) box.firstElementChild.remove(); box.scrollTop = box.scrollHeight; }, 100); return true; })()`;
const untilMoving = async (p, ms, ok = (q) => q.moving) => {
    const t0 = Date.now();
    while (Date.now() - t0 < ms) { const q = await evalIn(p, PROBE); if (q && ok(q)) return { s: Math.round((Date.now() - t0) / 100) / 10, p: q }; }
    return { s: -1, p: await evalIn(p, PROBE) };
};
const AT = (sel) => `(() => { const n = document.querySelector(${JSON.stringify(sel)}); if (!n) return null; const r = n.getBoundingClientRect();
    return r.width && r.height && r.bottom <= innerHeight && getComputedStyle(n).visibility !== 'hidden' ? { x: r.left + r.width / 2, y: r.top + r.height / 2 } : null; })()`;
// What a viewer presses. The shared row's picture in picture waits for its rewind bar (channel.css), and Live's row has
// none: in both, picture in picture is the browser's (its menu, or the media session as the tab is left).
const SEL = MODE === 'on'
    ? { mute: '#video-overlay .ov-player-mute', vol: '#video-overlay .ov-player-volume-slider', full: '#video-overlay .ov-player-full' }
    : { mute: '#btn-volume', vol: '#volume-slider', full: '#btn-fullscreen' };
const mouse = (p, type, { x, y }) => p.send('Input.dispatchMouseEvent', { type, x, y, button: type === 'mouseMoved' ? 'none' : 'left', clickCount: 1 });
async function press(p, sel) {
    await mouse(p, 'mouseMoved', await evalIn(p, AT('#video-container')));
    await wait(400);
    const at = await evalIn(p, AT(sel));
    if (at) for (const type of ['mouseMoved', 'mousePressed', 'mouseReleased']) await mouse(p, type, at);
    return at;
}

async function scenario(br, pub, scn, pubPort) {
    const p = await tab(br);
    await p.send('Page.addScriptToEvaluateOnNewDocument', { source: `try { if (!sessionStorage.getItem('rig')) { sessionStorage.setItem('rig', '1');
        localStorage.setItem('openvibe_player_muted', '${scn === 'muted' ? '1' : '0'}'); localStorage.setItem('openvibe_player_volume', '60'); } } catch (e) {}` });
    await br.send('Target.activateTarget', { targetId: p.id });
    const t0 = Date.now();
    await p.send('Page.navigate', { url: BASE + PAGE });
    const first = await untilMoving(p, 30000);
    const out = { mode: MODE, scn, start: first.s < 0 ? -1 : Math.round((Date.now() - t0) / 100) / 10, first: first.p };
    const box = await evalIn(p, AT('#video-container'));
    if (box) for (const type of ['mousePressed', 'mouseReleased']) await mouse(p, type, box);   // the rig's first press, as rig2.js
    await wait(2500);
    let other = null;
    const hide = async () => { other = (await br.send('Target.createTarget', { url: 'about:blank' })).result.targetId; await wait(1000); };
    const show = async () => { await br.send('Target.activateTarget', { targetId: p.id }); await br.send('Target.closeTarget', { targetId: other }); await wait(300); };
    const ratio = (q) => (q.h ? q.w / q.h : 0);
    if (scn === 'sound' || scn === 'muted' || scn === 'freeze') {
        await hide();
        if (scn === 'freeze') { await wait(2000); await p.send('Page.setWebLifecycleState', { state: 'frozen' }); await wait(20000); p.log.push(`${Date.now() % 100000} rig: active`); await p.send('Page.setWebLifecycleState', { state: 'active' }); await wait(1000); p.log.push(`${Date.now() % 100000} rig: shown`); }
        else { await wait(25000); out.whileHidden = await evalIn(p, PROBE); }
        await show();
        out.back = await untilMoving(p, 20000);
    } else if (scn === 'drop') {
        const rules = path.join(TMP, 'drop.nft');
        fs.writeFileSync(rules, `table inet rig {\n  chain c {\n    type filter hook input priority 0;\n    udp sport != ${pubPort} udp dport != ${pubPort} drop\n  }\n}\n`);
        execFileSync('nft', ['-f', rules]);
        await p.send('Network.emulateNetworkConditions', { offline: true, latency: 0, downloadThroughput: -1, uploadThroughput: -1 });
        await wait(2000);
        out.during = await evalIn(p, PROBE);
        await wait(1800);
        execFileSync('nft', ['delete', 'table', 'inet', 'rig']);
        await p.send('Network.emulateNetworkConditions', { offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1 });
        out.back = await untilMoving(p, 40000);
    } else if (scn === 'quality') {
        await evalIn(pub, 'window.__media.getVideoTracks()[0].applyConstraints({ width: 640, height: 480 })');
        out.down = await untilMoving(p, 20000, (q) => q.moving && Math.abs(ratio(q) - 4 / 3) < 0.05);
        out.downRow = await evalIn(p, AT(SEL.mute));
        await evalIn(pub, 'window.__media.getVideoTracks()[0].applyConstraints({ width: 1280, height: 720 })');
        out.back = await untilMoving(p, 20000, (q) => q.moving && Math.abs(ratio(q) - 16 / 9) < 0.05);
        out.backRow = await evalIn(p, AT(SEL.mute));
    } else if (scn === 'pip') {
        await evalIn(p, 'document.getElementById("video-element").requestPictureInPicture().then(() => "ok", (e) => e.message)', true);
        await wait(1500);
        out.inPip = await evalIn(p, 'document.pictureInPictureElement === document.getElementById("video-element")');
        out.whilePip = await evalIn(p, PROBE);
        await evalIn(p, 'document.exitPictureInPicture().then(() => "ok", (e) => e.message)', true);
        await wait(1000);
        out.back = await untilMoving(p, 10000);
        out.rowBack = await press(p, SEL.mute) && await press(p, SEL.mute);
    } else if (scn === 'fullscreen') {
        out.button = await press(p, SEL.full);
        await wait(1500);
        out.full = await evalIn(p, 'document.fullscreenElement ? document.fullscreenElement.id : null');
        out.whileFull = await evalIn(p, PROBE);
        out.muteInFull = await press(p, SEL.mute) && await press(p, SEL.mute);
        await evalIn(p, 'document.exitFullscreen().then(() => "ok", (e) => e.message)', true);
        await wait(1000);
        out.back = await untilMoving(p, 10000);
    } else if (scn === 'weak') {
        out.chat = await evalIn(p, CHAT_BUSY);
        out.keeps = await evalIn(p, DRAWN(10000));
        await p.send('Emulation.setCPUThrottlingRate', { rate: 6 });
        const r0 = p.recoveries;
        out.before = await evalIn(p, DRAWN(10000));   // the page as it was, while the player tells the two apart
        await wait(30000);                             // the room's steps, ten seconds each
        out.room = await evalIn(p, 'document.documentElement.hasAttribute("data-ov-room")');
        out.after = await evalIn(p, DRAWN(10000));
        out.recoveries = p.recoveries - r0;
        await p.send('Emulation.setCPUThrottlingRate', { rate: 1 });
    } else if (scn === 'volume') {
        await press(p, SEL.mute);
        await wait(500);
        out.muted = await evalIn(p, PROBE);
        await press(p, SEL.mute);
        await wait(500);
        out.unmuted = await evalIn(p, PROBE);
        await evalIn(p, `(() => { const s = document.querySelector(${JSON.stringify(SEL.vol)}); s.value = String(0.3 * (Number(s.max) || 1));
            s.dispatchEvent(new Event('input', { bubbles: true })); s.dispatchEvent(new Event('change', { bubbles: true })); })()`);
        await wait(500);
        out.at30 = await evalIn(p, PROBE);
        await p.send('Page.reload');
        out.kept = (await untilMoving(p, 30000)).p;
    }
    out.errors = p.errors.slice(0, 5);
    if (process.env.OV_RIG_LOG) out.log = p.log.slice(-40);
    await br.send('Target.closeTarget', { targetId: p.id });
    p.ws.close();
    return out;
}

(async () => {
    try {
        const br = await up();
        const pub = await tab(br);
        await pub.send('Page.navigate', { url: BASE + '/whip-publisher.html' });   // a page of Live's, for its origin
        await wait(2500);
        const pubPort = await evalIn(pub, PUBLISH);
        if (typeof pubPort !== 'number') throw new Error('publisher: ' + JSON.stringify(pubPort));
        for (let r = 1; r <= Number(ROUNDS); r++) {
            for (const scn of WHICH.split(',')) {
                try { console.log(JSON.stringify({ round: r, ...(await scenario(br, pub, scn, pubPort)) })); }
                catch (e) { console.log(JSON.stringify({ mode: MODE, scn, error: String(e && e.stack || e).slice(0, 300) })); }
            }
        }
    } catch (e) { console.log(JSON.stringify({ mode: MODE, error: String(e && e.stack || e).slice(0, 400) })); process.exitCode = 1; }
    for (const k of kids.slice().reverse()) { try { k.kill('SIGTERM'); } catch { /* gone */ } }
    await wait(2000);
    for (const k of kids) { try { k.kill('SIGKILL'); } catch { /* gone */ } }
    fs.rmSync(TMP, { recursive: true, force: true });
    process.exit();
})();
