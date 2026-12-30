'use strict';
/**
 * The DVR Chrome tests with LIVE_SHARED_PLAYER off and on (docs/player-controls.md, "Before the switch is on for
 * everyone"). With it on, the row and the rewind bar are openvibe-shared's (player.js, ov-timeline.js in the one row,
 * fed by public/js/stream-player-shared.js), and a test drives that bar by its own classes (.ovtl-track, .ovtl-prev,
 * .ovtl-next, .ovtl-share, .is-golive, .ovtl-thumb), never by Live's ids.
 *
 *   modes()          ['off', 'on'], or the one OV_SHARED_PLAYER_MODES names (off | on | off,on)
 *   sharedFile(p)    the file to answer a page's request p with, for what the shared row asks for: /shared/<name>.js|css
 *                    from the pinned openvibe-shared, and Live's /js/stream-player-shared.js and /js/dvr-markers.js;
 *                    null for anything else
 *   inPage           in-page helpers: window.__sharedUp(timeoutMs) turns the switch on and waits for the shared bar
 *                    (true once it is drawn), window.__sbar() reads it ({ start, end, ranges, now, left, width, top, y,
 *                    box }; null while it is not up), window.__emptyBoxes() how many painted frames since the bar came up
 *                    showed the preview with a picture box and no picture in it (none ever: emptyPicture 'time', and a
 *                    picture only once it has loaded)
 *   settled(p)       waits until the shared bar stops moving (the row lays itself out over a few frames, and again when
 *                    rewinding wakes Go live) and hands it back
 *   xAt(b, ms)       the x of a moment on the bar's clock
 */
const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..', '..');
const SHARED = path.join(root, 'node_modules', 'openvibe-shared');
const LIVE_FILES = { '/js/stream-player-shared.js': 'public/js/stream-player-shared.js', '/js/dvr-markers.js': 'public/js/dvr-markers.js' };

function modes() {
    const want = String(process.env.OV_SHARED_PLAYER_MODES || 'off,on').split(',').map((m) => m.trim());
    return ['off', 'on'].filter((m) => want.includes(m));
}

function sharedFile(pathname) {
    if (LIVE_FILES[pathname]) return path.join(root, LIVE_FILES[pathname]);
    const m = /^\/shared\/([a-z0-9-]+\.(?:js|css))$/.exec(pathname || '');
    const file = m && path.join(SHARED, m[1]);
    return file && fs.existsSync(file) ? file : null;
}

/** Turn the switch on in this page and wait for the shared bar: true once it is drawn. */
async function sharedUp(timeoutMs) {
    window.OV_LIVE_SHARED_PLAYER = true;
    setupVideoControls();
    const box = document.getElementById('video-container');
    const end = Date.now() + (timeoutMs || 8000);
    while (Date.now() < end) {
        if (box.classList.contains('ov-shared-bar') && document.querySelector('#video-overlay .ovtl-track')) {
            // Every painted frame from here: an open preview whose picture box shows with nothing in it is counted.
            if (window.__emptyBoxCount != null) return true;
            window.__emptyBoxCount = 0;
            const look = () => {
                const prev = document.querySelector('#video-overlay .ovtl-preview.is-show'), th = prev && prev.querySelector('.ovtl-thumb');
                if (th && getComputedStyle(th).display !== 'none' && !/url\(/.test(th.style.backgroundImage)) window.__emptyBoxCount++;
                requestAnimationFrame(look);
            };
            requestAnimationFrame(look);
            return true;
        }
        await new Promise((ok) => setTimeout(ok, 50));
    }
    return false;
}

/** The shared bar as its timeline has it, and where its track is (null while it is not up). */
function sbar() {
    const part = typeof _spShared === 'object' && _spShared && _spShared.player && _spShared.player.part('timeline');
    const t = part && part.timeline, track = document.querySelector('#video-overlay .ovtl-track');
    if (!t || !track || !document.getElementById('video-container').classList.contains('ov-shared-bar')) return null;
    const seg = t.segments(), r = track.getBoundingClientRect(), box = document.getElementById('video-container').getBoundingClientRect();
    return { start: seg.start, end: seg.end, ranges: seg.ranges.map((x) => [x.from, x.to]), now: +track.getAttribute('aria-valuenow'),
        left: r.left, width: r.width, top: r.top, y: r.top + r.height / 2, box: { left: box.left, right: box.right, top: box.top, bottom: box.bottom } };
}

function emptyBoxes() { return window.__emptyBoxCount || 0; }

const inPage = [sharedUp, sbar, emptyBoxes].map((f) => `window.__${f.name} = ${f.toString()};`).join('\n');

async function settled(p, timeoutMs = 5000) {
    const end = Date.now() + timeoutMs;
    let b = await p.evaluate('window.__sbar()');
    while (Date.now() < end) {
        await new Promise((ok) => setTimeout(ok, 250));
        const n = await p.evaluate('window.__sbar()');
        if (n && JSON.stringify(n) === JSON.stringify(b)) return n;
        b = n;
    }
    throw new Error('the shared bar never settled: ' + JSON.stringify(b));
}

const xAt = (b, ms) => b.left + b.width * (ms - b.start) / (b.end - b.start);

module.exports = { modes, sharedFile, inPage, settled, xAt };
