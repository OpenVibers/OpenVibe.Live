#!/usr/bin/env node
/**
 * The robot controls over the player: a real Chrome at 390×780 (phone upright), 844×390 (phone on its side)
 * and 1280×800. A tool, not part of `npm test` or CI: it needs a running site with a channel bound to a robot, and a
 * Chrome (openvibe-shared/browser-harness; OV_SKIP_BROWSER=1 skips, OV_REQUIRE_BROWSER=1 makes a missing one an error).
 *
 *   BASE=https://openvibe.live CHANNEL=/@Maticus npm run test:bot-overlay
 *   OUT=/tmp/shots BASE=http://127.0.0.1:4188 CHANNEL=/@rover node test/browser/bot-overlay.js
 *
 * It forces the live area visible when the channel is offline (the same trick the deploy check uses), chooses
 * "Controls: on the video", then checks:
 *   - the overlay slot never reaches into the player's controls bar, unmute overlay or the chat fold button
 *     (the controls' z-index stays below all three);
 *   - the frame is clipped to the controls (a clip-path with at least one rectangle), so a press in the middle
 *     of the picture reaches the player instead of the transparent iframe;
 *   - the card under the player is the one line with "Show panel";
 *   - a screenshot at each size under OUT (default: bot-overlay in the system's temporary folder).
 * Every wait is a ceiling on a condition (eventually), never a fixed sleep; presses are real mouse events.
 */
'use strict';
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const h = require('openvibe-shared/browser-harness');
const c = require('../helpers/chrome');
c.needChrome('bot-overlay');

const BASE = (process.env.BASE || 'https://openvibe.live').replace(/\/$/, '');
const CHANNEL = process.env.CHANNEL || '/@Maticus';
const OUT = process.env.OUT || path.join(os.tmpdir(), 'bot-overlay');
const SIZES = [[390, 780, 'portrait'], [844, 390, 'landscape'], [1280, 800, 'desktop']];

async function forceLive(page) {
    await c.run(page, () => {
        window.scrollTo(0, 0);
        const live = document.getElementById('ch-live-area');
        const off = document.getElementById('ch-offline-area');
        if (live) live.style.display = '';
        if (off) off.style.display = 'none';
        const channel = document.getElementById('page-channel');
        if (channel) channel.classList.add('ch-is-live');
        const v = document.getElementById('video-element');
        if (v) { v.style.display = 'block'; v.style.opacity = '1'; v.style.filter = 'none'; v.style.transform = 'none'; }
        const box = document.getElementById('video-container');
        if (box) box.style.background = '#0b0d12';
        // Offline there is no picture: the placeholder and its loader cover the player and eat the clicks.
        for (const el of document.querySelectorAll('#video-container .video-placeholder, #video-container [class*="player-placeholder"], #stream-switch-overlay, .ovld-host, #unmute-overlay')) {
            el.style.display = 'none';
            el.style.pointerEvents = 'none';
        }
    });
}

const visible = (sel) => `(() => { const e = document.querySelector(${JSON.stringify(sel)});
    return !!e && e.getClientRects().length > 0 && getComputedStyle(e).visibility === 'visible'; })()`;
const SLOT_FRAME = "(() => { const slot = document.getElementById('ch-bot-overlay-slot'); return !!(slot && !slot.hidden && slot.querySelector('iframe')); })()";

/** The channel page drawn, with the live area forced on (again, as long as the page's own render may still hide it). */
async function openLive(page, sel) {
    await h.eventually(async () => {
        await forceLive(page);
        if (!(await page.evaluate(visible(sel)))) throw new Error(`${sel} is not shown on ${CHANNEL}`);
    }, { timeout: 20000, every: 250 });
}

async function pickOverlay(page) {
    await openLive(page, '#ch-bot-mode-inline');
    if ((await page.evaluate("document.getElementById('ch-bot-mode-btn').getAttribute('data-mode')")) !== 'overlay') {
        // As a person does: the mouse comes over the player and the bar shows, then the press. A press on a bar that is
        // not shown yet only shows it (stream-player.js ovControlsWake, #1683), so a press at once would never open the menu.
        await c.hover(page, '#video-container');
        await c.until(page, "Number(getComputedStyle(document.getElementById('video-overlay')).opacity) > 0.98", { timeout: 5000, why: 'the player bar shows under the mouse' });
        await c.click(page, '#ch-bot-mode-btn');
        await c.click(page, '#ch-bot-mode-menu [data-bot-mode="overlay"]');
    }
    await c.until(page, SLOT_FRAME, { timeout: 20000, why: 'the controls frame is in the overlay slot' });
    await c.until(page, visible('#ch-bot-overlay-slot iframe'), { timeout: 20000, why: 'the controls frame is shown' });
}

(async () => {
    fs.mkdirSync(OUT, { recursive: true });
    const browser = await c.start({ network: true });
    const context = await browser.newContext();   // one context: the viewer's choice carries from size to size
    let failed = 0;
    for (const [width, height, name] of SIZES) {
        // A desktop browser at each size (no phone user agent or touch), as before.
        const page = await h.openPage(browser, context, { width: 1280, height: 800 });
        await page.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false });
        await page.goto(BASE + CHANNEL);
        try {
            assert.strictEqual(page.state.doc && page.state.doc.status, 200, `${BASE + CHANNEL} answered`);
            await pickOverlay(page);
            // The frame reports its controls and the page clips it to them: the geometry is checked once it has settled.
            const m = await h.eventually(async () => {
                const m = await c.run(page, () => {
                    const rect = (el) => (el ? el.getBoundingClientRect().toJSON() : null);
                    const z = (el) => { if (!el) return null; const v = getComputedStyle(el).zIndex; return v === 'auto' ? 0 : Number(v) || 0; };
                    const slot = document.getElementById('ch-bot-overlay-slot');
                    const player = document.getElementById('video-container');
                    const bar = player && player.querySelector('.video-overlay');
                    const unmute = document.getElementById('unmute-overlay');
                    const fold = document.getElementById('ch-chat-reopen');
                    const frame = slot && slot.querySelector('iframe');
                    return {
                        slot: rect(slot), player: rect(player), bar: rect(bar), unmute: rect(unmute), fold: fold && !fold.hidden ? rect(fold) : null,
                        zSlot: z(slot), zBar: z(bar), zUnmute: z(unmute), zFold: z(fold),
                        clip: frame ? (frame.style.clipPath || getComputedStyle(frame).clipPath) : null,
                        cardLine: (() => { const el = document.getElementById('ch-bot-card-line'); return el ? !el.hidden : false; })(),
                        cardFrame: !!document.querySelector('#ch-bot-container iframe'),
                    };
                });
                assert.ok(m.slot && m.player, 'the player and its overlay slot are on the page');
                assert.ok(m.slot.bottom <= m.bar.top + 0.5, `the slot ends above the player's bar (slot ${m.slot.bottom} > bar ${m.bar.top})`);
                if (m.fold) assert.ok(m.slot.right <= m.fold.left || m.slot.left >= m.fold.right || m.slot.bottom <= m.fold.top || m.slot.top >= m.fold.bottom, 'the slot never covers the chat fold button');
                assert.ok(m.zSlot < m.zBar, `the slot stays under the player's bar (${m.zSlot} < ${m.zBar})`);
                if (m.unmute) assert.ok(m.zSlot < m.zUnmute, `and under the unmute pill (${m.zSlot} < ${m.zUnmute})`);
                if (m.fold && m.zFold != null) assert.ok(m.zSlot < m.zFold, `and under the chat fold button (${m.zSlot} < ${m.zFold})`);
                assert.ok(m.clip && /M\s*\d+\s+\d+/.test(m.clip), `the frame is clipped to its controls (${m.clip})`);
                assert.ok(m.cardLine && !m.cardFrame, 'the card under the player is the one-line state, not a second frame');
                return m;
            }, { timeout: 15000, every: 250 });
            // The browser's "Tap for sound" layer over the picture lets a press on a control through to the frame
            // (the owner, 2026-12-03: the horn and lights worked only sometimes), and its pill is still a button.
            const layer = await c.run(page, (clip) => {
                const box = document.getElementById('video-container');
                let made = false;
                let ov = document.getElementById('unmute-overlay');
                if (!ov) {
                    made = true;
                    ov = document.createElement('div');
                    ov.id = 'unmute-overlay';
                    ov.className = 'unmute-overlay';
                    ov.innerHTML = '<span class="unmute-pill">Tap for sound</span>';
                    box.appendChild(ov);
                }
                ov.style.display = '';
                ov.style.pointerEvents = '';
                const frame = document.querySelector('#ch-bot-overlay-slot iframe');
                const fr = frame.getBoundingClientRect();
                const r = /M\s*(\d+)\s+(\d+)\s*H\s*(\d+)\s*V\s*(\d+)/.exec(clip);
                const x = fr.left + (Number(r[1]) + Number(r[3])) / 2;
                const y = fr.top + (Number(r[2]) + Number(r[4])) / 2;
                const atControl = document.elementFromPoint(x, y);
                const pill = ov.querySelector('.unmute-pill').getBoundingClientRect();
                const atPill = document.elementFromPoint(pill.left + 4, pill.top + pill.height / 2);
                if (made) ov.remove();
                return { atControl: atControl && atControl.tagName, atPill: atPill && atPill.className };
            }, m.clip);
            assert.strictEqual(layer.atControl, 'IFRAME', `a press on a robot control reaches the frame through the sound layer (got ${layer.atControl})`);
            assert.ok(/unmute-pill/.test(layer.atPill || ''), `the "Tap for sound" pill is still a button (got ${layer.atPill})`);
            // A press in the middle of the picture must reach the player, not the transparent frame.
            const cx = m.player.x + m.player.width / 2;
            const cy = m.player.y + m.player.height / 2;
            await c.run(page, () => {
                window.__ovVideoClicks = 0;
                const player = document.getElementById('video-container');
                player.addEventListener('click', (e) => { if (!e.target.closest || !e.target.closest('#ch-bot-overlay-slot')) window.__ovVideoClicks++; }, true);
            });
            const hit = await c.run(page, ([x, y]) => {
                const el = document.elementFromPoint(x, y);
                return { id: el && el.id, inSlot: !!(el && el.closest && el.closest('#ch-bot-overlay-slot')) };
            }, [cx, cy]);
            assert.ok(!hit.inSlot, `the centre of the picture is not the overlay frame (element ${hit.id || '?'})`);
            await c.clickAt(page, cx, cy);
            await c.until(page, 'window.__ovVideoClicks >= 1', { timeout: 3000, why: 'a press outside the controls reaches the player' });
            const errors = c.thrown(page);
            assert.deepStrictEqual(errors, [], `no page errors (${errors.join(' · ')})`);
            const shot = path.join(OUT, `bot-overlay-${width}x${height}-${name}.png`);
            await c.screenshot(page, shot);
            // The viewer's choice is remembered: a reload of the same channel and robot keeps the controls on the video
            // even though the streamer's default is under it.
            if (name === 'portrait') {
                page.state.doc = null;
                await page.send('Page.reload', {});
                await page.settle();
                await openLive(page, '#ch-bot-mode-inline');
                await c.until(page, SLOT_FRAME, { timeout: 20000, why: 'the controls frame is back in the overlay slot after a reload' });
                assert.strictEqual(await page.evaluate("document.getElementById('ch-bot-mode-btn').getAttribute('data-mode')"), 'overlay', 'the viewer choice survives a reload');
            }
            console.log(`  ✓ ${width}×${height}: slot above the bar (${Math.round(m.bar.top - m.slot.bottom)} px clear), clipped, press passes through → ${shot}`);
        } catch (e) {
            failed++;
            console.log(`  ✗ ${width}×${height}: ${e.message}`);
            try { await c.screenshot(page, path.join(OUT, `bot-overlay-${width}x${height}-${name}-fail.png`)); } catch { /* */ }
        }
        await page.close();
    }
    await browser.close();
    if (failed) { console.log(`bot-overlay: ${failed} failed`); process.exit(1); }
    console.log('bot-overlay: all passed');
})();
