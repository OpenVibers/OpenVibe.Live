/**
 * home-tour.js — "One stream. Everywhere." — the restream pipeline on the home page.
 *
 * Redrawn 12-15 (the owner's shot: "reduce top pad … improve header font/text style and sizing so uses the available
 * space better", the six "you send" rows → "a visually pleasing thing that shows the different streaming methods with
 * animations/effects between them in a little square", the destinations "too similar … make it clear you can have the
 * same restream cloned to multiple sites … consider that we will have a shitload of supported restream sites … all
 * interconnected and powered by openre.stream with your openvibe account", the feature pills "redesign … more modern and
 * make better use of the available space").
 *
 *   1. You send: one square that turns through every way in (cam, screen, OBS, ffmpeg, a robot, any encoder), with a
 *      button for each under it.
 *   2. The hub: OpenVibe.Live, the stream going in and coming out as beams.
 *   3. It lands on: a grid of sites, each lit in turn as the same stream arrives on it (a copy per site), and a line on
 *      what carries it: OpenRestream (openre.stream), with your OpenVibe account. The grid wraps, so ten or forty sites
 *      fit the same way.
 *
 * Static content, no API. All motion is transform/opacity, runs only while the tour is on screen (.is-on, from an
 * IntersectionObserver), follows html[data-ov-motion] (Calm moves less, Off holds still) and stops under rs-lite.
 * Mounted into #home-tour-mount under the hero buttons.
 */
(function () {
    'use strict';
    // Every way in. The pairs are real ingest paths (server/streaming/*): WebRTC from the browser, RTMP and WHIP from
    // encoders, the JSMPEG relay for scripts and small boards.
    const SRC = [
        { id: 'cam', icon: 'fa-solid fa-video', label: 'Your camera', sub: 'phone or browser, nothing to install' },
        { id: 'screen', icon: 'fa-solid fa-display', label: 'Your screen', sub: 'share a window or a tab' },
        { id: 'obs', icon: 'fa-solid fa-sliders', label: 'OBS · Streamlabs', sub: 'RTMP or WHIP' },
        { id: 'ffmpeg', icon: 'fa-solid fa-terminal', label: 'ffmpeg · scripts', sub: 'RTMP · WHIP · JSMPEG' },
        { id: 'robot', icon: 'fa-solid fa-robot', label: 'A robot or a Pi', sub: 'viewers can drive it' },
        { id: 'encoder', icon: 'fa-solid fa-microchip', label: 'Any encoder', sub: 'hardware · Larix · drones' },
    ];
    // Where OpenRestream sends it today (OpenRestream server/ui/platforms.js) and RobotStreamer; any RTMP server closes
    // the grid. A new site is one more tile.
    const DST = [
        { id: 'twitch', icon: 'fa-brands fa-twitch', label: 'Twitch', color: '#a970ff' },
        { id: 'youtube', icon: 'fa-brands fa-youtube', label: 'YouTube', color: '#ff3b3b' },
        { id: 'kick', word: 'K', label: 'Kick', color: '#53fc18' },
        { id: 'x', icon: 'fa-brands fa-x-twitter', label: 'X', color: '#e7e9ea' },
        { id: 'tiktok', icon: 'fa-brands fa-tiktok', label: 'TikTok', color: '#fe2c55' },
        { id: 'facebook', icon: 'fa-brands fa-facebook', label: 'Facebook', color: '#3b8df2' },
        { id: 'linkedin', icon: 'fa-brands fa-linkedin', label: 'LinkedIn', color: '#3a8fd9' },
        { id: 'rs', icon: 'fa-solid fa-robot', label: 'RobotStreamer', color: '#7dd3fc' },
        { id: 'rtmp', icon: 'fa-solid fa-plus', label: 'Any RTMP', color: '#cbd5e1' },
    ];
    // What comes with it. Restreaming itself is the diagram above, so it is not said again here.
    const FEATURES = [
        ['fa-gauge-high', 'Under a second', 'WebRTC from the browser'],
        ['fa-comments', 'One chat', 'every platform in one place'],
        ['fa-language', 'Translated chat', 'both ways, automatically'],
        ['fa-face-grin-squint-tears', 'Your emotes', '7TV, BTTV and FFZ'],
        ['fa-volume-high', 'Sound commands', 'viewers play your sounds'],
        ['fa-gamepad', 'Robot controls', 'viewers drive hardware'],
        ['fa-scissors', 'Clips and VODs', 'and AI moments, cut for you'],
        ['fa-newspaper', 'The Rundown', 'what you talked about, written up'],
        ['fa-clipboard-list', 'After-show reports', 'how the stream went'],
        ['fa-brands fa-github', 'Open source', 'every line of it'],
    ];
    const ROTATE_MS = 2600;

    let _on = false, _src = 0, _timer = 0, _heldUntil = 0;

    const motionOff = () => document.documentElement.getAttribute('data-ov-motion') === 'off';

    function mount() {
        const el = document.getElementById('home-tour-mount');
        if (!el || el.dataset.mounted) return;
        el.dataset.mounted = '1';
        el.innerHTML = `
            <section class="tour" aria-label="Stream from OpenVibe.Live and restream everywhere">
                <div class="tour-head">
                    <h2>One stream. <span class="tour-every">Everywhere.</span></h2>
                    <p>Go live here once and the same stream plays on every site you pick, at the same time. Your chat, emotes, sound commands, robot controls, VODs and clips stay in one place.</p>
                </div>
                <div class="tour-flow" id="tour-stage">
                    <figure class="tour-in" aria-label="Ways to go live">
                        <figcaption class="tour-step">You send</figcaption>
                        <div class="tour-in-card" aria-live="off">
                            <span class="tour-in-scan" aria-hidden="true"></span>
                            ${SRC.map((s, i) => `<div class="tour-in-face${i ? '' : ' is-on'}" data-src="${s.id}"${i ? ' aria-hidden="true"' : ''}><span class="tour-in-ico"><i class="${s.icon}" aria-hidden="true"></i></span><b>${s.label}</b><small>${s.sub}</small></div>`).join('')}
                        </div>
                        <div class="tour-in-picks" role="group" aria-label="Ways to go live">
                            ${SRC.map((s, i) => `<button type="button" class="tour-in-pick${i ? '' : ' is-on'}" data-i="${i}" aria-pressed="${i ? 'false' : 'true'}" title="${s.label}" aria-label="${s.label}"><i class="${s.icon}" aria-hidden="true"></i></button>`).join('')}
                        </div>
                    </figure>
                    <div class="tour-beam" aria-hidden="true"><i></i><i></i><i></i></div>
                    <figure class="tour-hub">
                        <div class="tour-core" data-node="core">
                            <span class="tour-core-ring"></span><span class="tour-core-ring tour-core-ring--2"></span>
                            <span class="tour-core-logo"><span class="ov-mark" data-size="34" data-tone="white"></span></span>
                            <b>OpenVibe.Live</b>
                        </div>
                    </figure>
                    <div class="tour-beam tour-beam--out" aria-hidden="true"><i></i><i></i><i></i></div>
                    <figure class="tour-out" aria-label="Where it plays">
                        <figcaption class="tour-step">It plays on all of them at once</figcaption>
                        <ul class="tour-sites">
                            ${DST.map((d, i) => `<li class="tour-site" style="--c:${d.color};--i:${i}" data-node="${d.id}"><span class="tour-site-screen" aria-hidden="true"><span class="tour-site-pic"></span><span class="tour-site-live"></span></span><span class="tour-site-name">${d.icon ? `<i class="${d.icon}" aria-hidden="true"></i>` : `<span class="tour-site-word" aria-hidden="true">${d.word}</span>`}${d.label}</span></li>`).join('')}
                        </ul>
                        <p class="tour-out-note"><i class="fa-solid fa-circle-nodes" aria-hidden="true"></i><span>Carried by <a href="https://openre.stream" rel="noopener">openre.stream</a> with your OpenVibe account: turn sites on and off in one place, and new ones keep arriving.</span></p>
                    </figure>
                </div>
                <ul class="tour-features">${FEATURES.map(([i, t, s], k) => `<li class="tour-feat" style="--i:${k}"><i class="${i.startsWith('fa-brands') ? i : 'fa-solid ' + i}" aria-hidden="true"></i><span><b>${t}</b><small>${s}</small></span></li>`).join('')}</ul>
                <!-- Filled by setupNextUp() in guides-live.js: the progress quest for signed-in streamers, the join
                     panel for everyone else. The link below is the no-JS fallback and what a crawler sees. -->
                <div class="tour-quest-slot" id="tour-next-up" data-fx-viewport>
                    <a class="btn btn-outline btn-lg" href="/broadcast?guide=golive:restream" onclick="event.preventDefault(); if (typeof startRestreamGuide === 'function') startRestreamGuide();"><i class="fa-solid fa-satellite-dish"></i> Set up restreaming</a>
                </div>
            </section>`;
        // Signed-in streamers get a context-aware button: the next thing they haven't set up.
        const nextUp = () => {
            if (typeof setupNextUp === 'function') setupNextUp(document.getElementById('tour-next-up'));
            if (typeof setupHeroNextUp === 'function') setupHeroNextUp(document.getElementById('hero-next-up'));
        };
        setTimeout(nextUp, 900); setTimeout(nextUp, 3500);

        const tour = el.querySelector('.tour');
        el.querySelectorAll('.tour-in-pick').forEach((b) => b.addEventListener('click', () => {
            // A pick holds that way in for a while before the square turns on by itself again.
            _heldUntil = Date.now() + 12000;
            show(el, Number(b.dataset.i));
        }));
        // Motion only while the tour is on screen: the square's turn, the beams and the sites' light.
        if ('IntersectionObserver' in window) {
            new IntersectionObserver((entries) => {
                for (const en of entries) {
                    _on = en.isIntersecting;
                    tour.classList.toggle('is-on', _on);
                    if (_on) start(el); else stop();
                }
            }, { rootMargin: '120px 0px' }).observe(tour);
        } else {
            _on = true; tour.classList.add('is-on'); start(el);
        }
    }

    function show(el, i) {
        _src = (i + SRC.length) % SRC.length;
        el.querySelectorAll('.tour-in-face').forEach((f, k) => {
            f.classList.toggle('is-on', k === _src);
            if (k === _src) f.removeAttribute('aria-hidden'); else f.setAttribute('aria-hidden', 'true');
        });
        el.querySelectorAll('.tour-in-pick').forEach((b, k) => { b.classList.toggle('is-on', k === _src); b.setAttribute('aria-pressed', String(k === _src)); });
    }
    function start(el) {
        stop();
        if (motionOff() || document.documentElement.classList.contains('rs-lite')) return;
        _timer = setInterval(() => {
            if (!_on || document.hidden || Date.now() < _heldUntil) return;
            show(el, _src + 1);
        }, ROTATE_MS);
    }
    function stop() { if (_timer) { clearInterval(_timer); _timer = 0; } }

    window.OVHomeTour = { mount, SRC, DST, FEATURES };
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', mount); else mount();
})();
