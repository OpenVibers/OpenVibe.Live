'use strict';

const { applyStandaloneCsp } = require('../web/standalone-csp');
const themePaint = require('../web/theme-paint');
const escHtml = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

// Snapshot of Network /api/frame nav hosts (2026-11-08), plus the wildcard host rule.
const FALLBACK_SITES = [
    'https://openvibe.live', 'https://openvibe.community', 'https://openvibe.chat', 'https://openvibe.video',
    'https://openvibe.pics', 'https://openvibe.download', 'https://openvibe.tools', 'https://openvibe.bot',
    'https://openvibe.space', 'https://openvibe.news', 'https://openvibe.tips', 'https://openvibe.vip',
    'https://openvibe.games', 'https://openvibe.blog', 'https://openvibe.coupons', 'https://openvibe.deals',
    'https://openvibe.trade', 'https://openvibe.report', 'https://openvibe.wiki', 'https://openvibe.exchange',
    'https://openvibe.actor', 'https://openvibe.network', 'https://openvibe.media', 'https://openvibe.host',
    'https://openvibe.reviews', 'https://openvibe.design', 'https://openvibe.work', 'https://openvibe.domains',
    'https://openvibe.today', 'https://openvibe.fun', 'https://open.shoes', 'https://openvibe.casino',
    'https://openvibe.tours', 'https://openvibe.meme', 'https://openvibe.vision', 'https://openvibe.cam',
    'https://openvibe.services', 'https://connect.openvibe.website', 'https://openvibe.run', 'https://openvibe.help',
    'https://openvibe.zone', 'https://openvibe.surf', 'https://openvibe.codes', 'https://openvibe.quest',
    'https://openvibe.food', 'https://openvibe.rent', 'https://openvibe.homes', 'https://openvibe.watch',
    'https://openvibe.events', 'https://openre.stream', 'https://search.openvibe.network', 'https://openvibe.email',
    'https://openvibe.link', 'https://openvibe.website',
];
let cachedSites = null;
let cachedAt = 0;
async function frameSites() {
    if (cachedSites && Date.now() - cachedAt < 5 * 60_000) return cachedSites;
    try {
        const response = await require('../net/egress').fetchText('https://openvibe.network/api/frame', { timeoutMs: 1500, maxBytes: 256 * 1024 });
        if (response.status !== 200) throw new Error('frame list unavailable');
        const body = JSON.parse(response.text);
        const values = Array.isArray(body) ? body : (body.sites || body.origins || body.frames || body.nav || []);
        const sites = values.map((v) => typeof v === 'string' ? v : v.origin || v.url || (v.host && `https://${v.host}`)).filter((v) => typeof v === 'string').map((v) => v.replace(/\/$/, '')).filter((v) => /^https:\/\/[a-z0-9.-]+(?::\d+)?$/.test(v));
        if (!sites.length) throw new Error('empty frame list');
        cachedSites = [...new Set(["'self'", ...sites, 'https://*.openvibe.website'])];
    } catch { cachedSites ||= ["'self'", ...FALLBACK_SITES, 'https://*.openvibe.website']; }
    cachedAt = Date.now();
    return cachedSites;
}
/**
 * The player's loading card (stream-player.js draws it into .video-placeholder) as a small frame shows it: the step's
 * title and one line under it, never the steps, the progress rail, the diagnostics or the protocol's name. The embed is
 * also the card that follows a person to other OpenVibe sites (Shared overlay.js, 160 to 320 px on a phone); without
 * these rules its markup was raw stacked text ("WebRTC SFU", "Step 5 of 6", "LIVE", "Almost there"; the owner's phone on
 * openvibe.video, 12-13). Under 360 px wide or 200 px high only the title stays. The title breathes while it waits.
 */
const LOADER_CSS = '.player-loader-shell{position:absolute;inset:0;display:grid;place-content:center;gap:6px;padding:16px;text-align:center;background:#000}'
    + '.player-loader-visual,.player-loader-steps,.player-loader-progress,.player-loader-expanded,.player-loader-actions,.player-loader-diagnostics,.player-loader-meta,.player-loader-badge,.player-loader-kicker,.player-loader-step{display:none!important}'
    + '.player-loader-title{margin:0;font-size:16px;font-weight:700;animation:ovplb 1.6s ease-in-out infinite}'
    + '.player-loader-brief,.player-loader-hint{margin:0;font-size:13px;color:#a1a1aa}'
    + '@keyframes ovplb{50%{opacity:.55}}'
    + '@media (max-width:360px),(max-height:200px){.player-loader-shell{padding:10px}.player-loader-title{font-size:14px}.player-loader-brief,.player-loader-hint{display:none}}'
    + '@media (prefers-reduced-motion:reduce){.player-loader-title{animation:none}}';
function html(origins = FALLBACK_SITES) {
    const originData = escHtml(JSON.stringify(origins.filter((o) => o !== "'self'")));
    const body = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>Live channel</title><style>*{box-sizing:border-box}${LOADER_CSS}html,body,#video-container{margin:0;width:100%;height:100%;background:#000;color:#fff;font:14px system-ui;overflow:hidden}#video-container{position:relative;display:grid;place-items:center}#video-canvas,#video-element{position:absolute;width:100%;height:100%;inset:0;object-fit:contain}.video-placeholder{position:absolute;inset:0;z-index:1}.badge{position:absolute;top:10px;left:10px;background:#e11d48;border-radius:4px;padding:3px 7px;font-size:12px;font-weight:700;z-index:5}.unmute-overlay{position:absolute;inset:0;z-index:2;cursor:pointer}.unmute-pill{position:absolute;left:12px;bottom:12px;z-index:3;display:flex;align-items:center;gap:6px;min-height:44px;padding:6px 12px;border:0;border-radius:999px;background:#242424;color:#fff;font:inherit;cursor:pointer}#offline{display:none;text-align:center;padding:24px}#offline img{width:64px;height:64px;border-radius:50%;object-fit:cover}#offline strong{display:block;margin-top:12px}#gate{display:none;position:absolute;inset:0;z-index:10;background:#111;place-content:center;text-align:center;padding:22px}#gate button{padding:10px 16px;min-height:44px}.player-internals{display:none!important}</style></head><body><main id="video-container" class="video-container" data-ov-embed-origins="${originData}"><div class="video-placeholder" style="display:none"></div><canvas id="video-canvas" style="display:none"></canvas><video id="video-element" playsinline muted autoplay style="display:none"></video><span id="live" class="badge" hidden>LIVE</span><div id="offline"></div><section id="gate"><h2>18+ content</h2><p>You must be 18 or older to view this stream.</p><button id="continue">I'm 18+ — Continue</button></section><div class="player-internals" aria-hidden="true"><button id="btn-play-pause"></button><button id="btn-volume" class="volume"></button><input id="volume-slider" type="range" value="75"><button id="btn-fullscreen"></button><button id="btn-clip"></button></div></main><script src="/js/dvr-time.js" defer></script><script src="/js/ov-wake.js" defer></script><script src="/js/stream-player.js" defer></script><script src="/js/channel-embed.js" defer></script></body></html>`;
    return themePaint.apply(body, true);
}
/**
 * A channel's database read failed: the channel may exist, so this is "try again" (503, never cached), never the 404
 * that tells a frame, a browser source or a crawler the channel is gone (plan card 79 OPS-06, as /@name's feed and twin).
 */
function unavailable(res) {
    return res.status(503).set({ 'Retry-After': '30', 'Cache-Control': 'no-store', 'X-Robots-Tag': 'noindex' })
        .type('text/plain').send('This channel could not be read just now. Try again in half a minute.');
}
async function page(req, res) {
    const username = String(req.params.username || '').replace(/^@/, '');
    if (!/^[A-Za-z0-9_]{3,24}$/.test(username)) return res.sendStatus(404);
    const db = require('../db/database');
    // A channel row has an account behind it, so the account read decides: it answering nothing is "not found", it
    // failing is not.
    let channel = null;
    try { channel = await db.getChannelByUsername(username).catch(() => null) || await db.getUserByUsername(username); } catch { return unavailable(res); }
    if (!channel) return res.sendStatus(404);
    const origins = await frameSites();
    res.set('Content-Security-Policy', `default-src 'self'; script-src 'self' 'unsafe-inline' 'wasm-unsafe-eval' https://cdn.jsdelivr.net; style-src 'self' 'unsafe-inline'; img-src 'self' https: data: blob:; media-src 'self' blob:; connect-src 'self' wss:; frame-ancestors ${origins.join(' ')}; base-uri 'none'; form-action 'none'`);
    applyStandaloneCsp(res, 'embed');
    res.set('Cache-Control', 'no-store').set('X-Robots-Tag', 'noindex');
    res.type('html').send(await require('../auth/ai-training').signal(res, html(origins), channel.user_id || channel.id));
}
/**
 * A stream's popout (12-02, the owner: "a popout version of the stream … not include any of the chat or page javascript
 * … i can use this as a browser source or others can too where it only shows the cam … just sound and video. full
 * screen. make it so you can still adjust volume"). /@user/popout is the channel's live stream, /@user/<slot>/popout
 * that slot's (its slug, as /@alex/adeept/popout, or its number): the site's player (stream-player.js) and
 * public/js/stream-popout.js, nothing else, filling the window, with a volume control that shows while the mouse moves.
 * Any page may frame it, and a browser source loads it on its own.
 */
const SLOT_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,39}$/;   // a slot's name may hold _ (database.js isValidManagedStreamSlug)
const VOLUME_ICON = '<svg viewBox="0 0 24 24" aria-hidden="true" focusable="false"><path d="M4 9v6h4l5 4V5L8 9z"/><path class="pv-wave" d="M16.5 8.5a5 5 0 0 1 0 7M19 6a8.5 8.5 0 0 1 0 12"/><path class="pv-x" d="M16 9l5 6M21 9l-5 6"/></svg>';
/**
 * The popout as a clean overlay (plan 176, the owner 12-18: a documented transparent mode for an OBS or browser overlay,
 * apart from the controls and from signing in). ?overlay=1 shows the picture alone on a clear ground: no black frame, no
 * loading card, no "Tap for sound" pill, no notes over the picture and no offline line. ?controls=0 hides the volume
 * control (keys still work); either works without the other. Neither reads a session, so a browser source that is not
 * signed in gets the same page; the 18+ question still shows, since it is not ours to skip. Both are off by default and
 * are classes on <html> from the server, so the first paint is already clean.
 */
function presentation(query) {
    const q = query && typeof query === 'object' ? query : {};
    const one = (v) => String(Array.isArray(v) ? v[0] : v == null ? '' : v);
    return { overlay: one(q.overlay) === '1', controls: one(q.controls) !== '0' };
}
const OVERLAY_CSS = 'html.pv-overlay,.pv-overlay body,.pv-overlay #video-container{background:transparent}'
    + '.pv-overlay .video-placeholder,.pv-overlay #offline,.pv-overlay .unmute-overlay,.pv-overlay .unmute-pill,.pv-overlay .camera-paused-note,'
    + '.pv-overlay .dvr-reconnecting,.pv-overlay #reconnecting-indicator{display:none!important}'
    + '.pv-bare .pv{display:none!important}.pv-bare body{cursor:none}';
function popoutHtml({ username, slot = null, title = '', overlay = false, controls = true }) {
    const label = slot ? `${username}/${slot.slug || slot.id}` : username;
    // slotRef: what the player's read names the slot by (its name, which an unlisted slot opens by; else its number).
    const cfg = escHtml(JSON.stringify({ username, slotId: slot ? slot.id : null, slotRef: slot ? String(slot.slug || slot.id) : null, label: `@${label}` }));
    const modes = [overlay && 'pv-overlay', !controls && 'pv-bare'].filter(Boolean).join(' ');
    const body = `<!doctype html><html lang="en"${modes ? ` class="${modes}"` : ''}><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>${escHtml(title || `@${label}`)} · OpenVibe Live</title>`
        + '<style>*{box-sizing:border-box}' + LOADER_CSS + 'html,body,#video-container{margin:0;width:100%;height:100%;background:#000;color:#fff;font:14px system-ui,sans-serif;overflow:hidden}'
        + '#video-container{position:relative;display:grid;place-items:center}#video-canvas,#video-element{position:absolute;width:100%;height:100%;inset:0;object-fit:contain}'
        + '.video-placeholder{position:absolute;inset:0;z-index:1}.player-internals{display:none!important}'
        + '#offline{position:relative;z-index:2;color:rgba(255,255,255,.55);font-size:13px}#offline[hidden],#gate[hidden]{display:none}'
        + '#gate{position:absolute;inset:0;z-index:10;display:grid;place-content:center;gap:10px;text-align:center;padding:22px;background:#111}#gate button{padding:10px 16px;border-radius:999px;border:0;font:inherit;font-weight:700;cursor:pointer}'
        + 'body:not(.pv-awake){cursor:none}'
        + '.pv{position:fixed;right:max(14px,env(safe-area-inset-right));bottom:max(14px,env(safe-area-inset-bottom));z-index:20;display:flex;align-items:center;gap:8px;padding:6px 12px 6px 6px;border-radius:999px;'
        + 'background:rgba(8,12,22,.6);border:1px solid rgba(255,255,255,.16);-webkit-backdrop-filter:blur(8px);backdrop-filter:blur(8px);opacity:0;transform:translateY(6px);transition:opacity .2s,transform .2s;pointer-events:none}'
        + 'body.pv-awake .pv,.pv:focus-within{opacity:1;transform:none;pointer-events:auto}'
        + '.pv button{display:grid;place-items:center;width:36px;height:36px;padding:0;border:0;border-radius:50%;background:transparent;color:#fff;cursor:pointer}.pv button:hover{background:rgba(255,255,255,.14)}'
        + '.pv svg{width:22px;height:22px;fill:none;stroke:currentColor;stroke-width:2;stroke-linecap:round;stroke-linejoin:round}.pv svg path:first-child{fill:currentColor}'
        + '.pv .pv-x{display:none}.pv button[data-muted="true"] .pv-x{display:inline}.pv button[data-muted="true"] .pv-wave{display:none}'
        + '.pv input{width:min(140px,28vw);accent-color:#fff;cursor:pointer}'
        + '.pv :focus-visible{outline:2px solid #fff;outline-offset:2px}'
        + '.pv-fill #video-canvas,.pv-fill #video-element{object-fit:cover}'
        + 'html.pv-clear,.pv-clear body,.pv-clear #video-container{background:transparent}' + OVERLAY_CSS
        + '@media (prefers-reduced-motion:reduce){.pv{transition:none}}</style></head>'
        + `<body><main id="video-container" class="video-container" data-ov-popout="${cfg}"><div class="video-placeholder" style="display:none"></div>`
        + '<canvas id="video-canvas" style="display:none"></canvas><video id="video-element" playsinline autoplay style="display:none"></video>'
        + '<p id="offline" hidden></p>'
        + '<section id="gate" hidden><h2>18+ content</h2><p>You must be 18 or older to view this stream.</p><button id="continue" type="button">I\'m 18+, continue</button></section>'
        + '<div class="player-internals" aria-hidden="true"><button id="btn-play-pause"></button><button id="btn-volume" class="volume"></button><input id="volume-slider" type="range" value="75"><button id="btn-fullscreen"></button><button id="btn-clip"></button></div>'
        + '</main>'
        + `<div class="pv" id="pv" role="group" aria-label="Volume"><button type="button" id="pv-mute" aria-label="Mute">${VOLUME_ICON}</button><input id="pv-vol" type="range" min="0" max="100" step="1" value="75" aria-label="Volume"></div>`
        + `<script src="/js/dvr-time.js" defer></script><script src="/js/ov-wake.js" defer></script><script src="/js/stream-player.js" defer></script><script src="/js/stream-popout.js" defer></script></body></html>`;
    return overlay ? body : themePaint.apply(body, true);
}
async function popout(req, res) {
    const username = String(req.params.username || '').replace(/^@/, '');
    const slotParam = req.params.slot != null ? String(req.params.slot) : null;
    if (!/^[A-Za-z0-9_]{3,24}$/.test(username) || (slotParam != null && !SLOT_RE.test(slotParam))) return res.sendStatus(404);
    const db = require('../db/database');
    let user = null;
    let slot = null;
    try {
        user = await db.getUserByUsername(username);
        if (user && slotParam != null) {
            slot = /^\d+$/.test(slotParam)
                ? await db.get('SELECT id, slug, title, COALESCE(unlisted, false) AS unlisted FROM managed_streams WHERE user_id = ? AND id = ?', [user.id, Number(slotParam)])
                : await db.get('SELECT id, slug, title, COALESCE(unlisted, false) AS unlisted FROM managed_streams WHERE user_id = ? AND lower(slug) = lower(?)', [user.id, slotParam]);
        }
    } catch { return unavailable(res); }
    if (!user || (slotParam != null && !slot)) return res.sendStatus(404);
    // A named unlisted slot opens by its name only: by its number (it counts up) this page would tell the name.
    if (slot && slot.unlisted && !db.unlistedSlotOpens(slot, slotParam)) return res.sendStatus(404);
    res.set('Content-Security-Policy', "default-src 'self'; script-src 'self' 'unsafe-inline' 'wasm-unsafe-eval' https://cdn.jsdelivr.net; style-src 'self' 'unsafe-inline'; img-src 'self' https: data: blob:; media-src 'self' blob:; connect-src 'self' wss:; frame-ancestors *; base-uri 'none'; form-action 'none'");
    applyStandaloneCsp(res, 'popout');
    res.set('Cache-Control', 'no-store').set('X-Robots-Tag', 'noindex');
    const body = popoutHtml({ username: user.username, slot, title: slot ? slot.title : (user.display_name || user.username), ...presentation(req.query) });
    res.type('html').send(await require('../auth/ai-training').signal(res, body, user.id));
}

module.exports = { LOADER_CSS, page, popout, popoutHtml, presentation, frameSites, html, FALLBACK_SITES };
