'use strict';
/**
 * The dashboard's Overlays tab as a surface a person may arrange (plan card 51, UX-02): its cards are the parts of
 * the ui.surface@1 catalog `live.overlays`, and the person's ui.layout@1 for it is kept in their OpenVibe.Network
 * account, one per device class (Network's /api/v1/me/layouts, the same store Bot's controls use).
 *
 *   GET  /api/me/arrange/live.overlays?device=phone|tablet|computer   { catalog, layout }  (layout null: the default)
 *   PUT  /api/me/arrange/live.overlays?device=…   { layout, writer, seq }   Network's saved layout
 *   POST /api/me/arrange/live.overlays/reset?device=…   { writer, seq }    204: the default again on that device
 *
 * Writes keep the order the person pressed them in (PR #1708's review: Save, a reload, then Reset ended at the Save
 * when the older Save reached Network last). Network has no conditional write, so Live keeps the order: one person's
 * writes for one device go to Network one at a time, each after the one before it has answered (a Reset waits for a
 * Save still on its way there), and every write names the page that pressed it (writer: a random id the browser tab
 * keeps across reloads) and when (seq: larger for each press, the same for a write sent again). A write older than one
 * that page already sent is answered 409 { stale: true } and never reaches Network. Pages are not ordered against each
 * other (their clocks may differ), only each page's own presses; the memory is in this process, for LINE_MS. A write
 * Network is slow to answer is answered 502 after ANSWER_MS, but the next write waits for Network's own answer (up to
 * HOLD_MS): Network goes on with a request whose caller gave up, so an aborted Save could otherwise land after the
 * Reset pressed after it.
 *
 * Every write also names the account the page is signed in as (user: its Live user id). The browser's session is
 * shared by its tabs, so a page left open as one person sends as whoever signed in last (a retry, or a press on that
 * page); such a write is answered 409 { other_account: true } and never reaches Network, so one person's arrangement
 * is never kept in another's account.
 *
 * Off unless LIVE_ARRANGE_OVERLAYS=1 (every route answers 404). A layout only orders and hides these cards: every
 * card is one the streamer already has, and no part is pressed, so it can never add an action. The tab is one column,
 * so no card may cover another (never_covers names every other card): what the editor shows, the order the tab reads
 * in and the order Tab walks are the same one. Each call carries only the Network session requireAuth verified for
 * this request (auth.verifiedNetworkToken), never a token read again from the headers: one person can never read or
 * reset another's layout, and a Live API token (hbt_) cannot arrange. A refused layout is refused here, in the
 * validator's plain words, before Network is asked.
 */
const express = require('express');
const uiLayout = require('openvibe-sdk/ui-layout');
const { requireAuth, verifiedNetworkToken } = require('../auth/auth');

const SURFACE = 'live.overlays';
const DEVICES = ['phone', 'tablet', 'computer'];
const IDS = ['guide', 'chat', 'viewers', 'alerts', 'stream', 'scenes'];
const card = (id, name) => ({ id, name, kind: 'list', required: false, pressed: false, min: { w: 2, h: 2 },
    styles: { tints: ['surface'], shapes: ['square'], label: true }, bindings: { keys: [], gamepad: [] },
    never_covers: IDS.filter((other) => other !== id) });
/** The parts, in the order the tab shows them by default; the element ids are in public/js/dashboard.js. */
const CATALOG = Object.freeze({
    id: SURFACE, version: 1, name: 'Overlays', description: 'The cards on the dashboard\'s Overlays tab.',
    devices: DEVICES,
    grid: { columns: { phone: 2, tablet: 2, computer: 2 }, cell_px: { phone: 64, tablet: 64, computer: 64 } },
    theme_tokens: ['surface'],
    parts: [card('guide', 'How to add an overlay'), card('chat', 'Chat on your stream'), card('viewers', 'Viewer count'),
        card('alerts', 'Alerts'), card('stream', 'Your stream as a source'), card('scenes', 'Starting, break and ending screens')],
});

const enabled = () => process.env.LIVE_ARRANGE_OVERLAYS === '1';

/** How long a person's write order is remembered after their last write, and how much is kept at most. */
const LINE_MS = 10 * 60 * 1000;
const MAX_LINES = 5000;
const MAX_WRITERS = 16;
const WRITER_RE = /^[A-Za-z0-9_-]{8,64}$/;
/** How long a caller waits for Network, and how long the next write in the same line waits for Network's answer. */
const ANSWER_MS = 8000;
const HOLD_MS = 30000;

/**
 * @param {object} [o]
 * @param {Function} [o.tokenOf] the Network session to act with; only tests replace it (the default is the one
 *   requireAuth verified for this request, and nothing for a Live API token)
 */
function createArrangeRouter({ auth = requireAuth, fetchImpl = (...a) => globalThis.fetch(...a),
    networkUrl = () => require('../config').openvibeToolsInternalUrl || 'http://127.0.0.1:4000',
    tokenOf = (req) => (req.authSource === 'network' ? verifiedNetworkToken(req) : null), now = Date.now,
    answerMs = ANSWER_MS, holdMs = HOLD_MS } = {}) {
    const router = express.Router();
    // `${user}|${device}` -> { tail: the last write's turn, busy: writes waiting or running, writers: writer -> seq, at }
    const lines = new Map();
    const lineFor = (key) => {
        let line = lines.get(key);
        if (!line) {
            if (lines.size >= MAX_LINES) {
                for (const [k, l] of lines) if (!l.busy && now() - l.at > LINE_MS) lines.delete(k);
                if (lines.size >= MAX_LINES) for (const [k, l] of lines) { if (!l.busy) { lines.delete(k); break; } }
            }
            line = { tail: Promise.resolve(), busy: 0, writers: new Map(), at: now() };
            lines.set(key, line);
        } else if (!line.busy && now() - line.at > LINE_MS) line.writers.clear();
        return line;
    };
    /** Runs `write` in this person's order for this device, or answers 409 when the page already sent a newer one. */
    const inOrder = async (req, res, write) => {
        const b = req.body || {};
        const writer = typeof b.writer === 'string' ? b.writer : '';
        if (!WRITER_RE.test(writer) || !Number.isSafeInteger(b.seq) || b.seq < 1) {
            return res.status(400).json({ error: 'Reload the page and try again (this write has no order).' });
        }
        if ((typeof b.user !== 'number' && typeof b.user !== 'string') || b.user === '') {
            return res.status(400).json({ error: 'Reload the page and try again (this write does not say whose it is).' });
        }
        if (String(b.user) !== String(req.user.id)) {
            return res.status(409).json({ error: 'This page was signed in as another account. Reload it to arrange yours.', other_account: true });
        }
        const line = lineFor(`${req.user.id}|${req.arrange.device}`);
        line.busy++;
        const turn = line.tail.then(async () => {
            line.at = now();
            if (b.seq < (line.writers.get(writer) || 0)) {
                return res.status(409).json({ error: 'A newer arrangement from this page was sent after this one.', stale: true });
            }
            // Kept before Network is asked: even if this write's answer is lost, no older one from this page follows it.
            line.writers.delete(writer);
            line.writers.set(writer, b.seq);
            if (line.writers.size > MAX_WRITERS) line.writers.delete(line.writers.keys().next().value);
            await write();
        });
        line.tail = turn.catch(() => {});
        try { await turn; } finally { line.busy--; line.at = now(); }
    };
    const path = `/${SURFACE}`;
    router.use(path, (req, res, next) => (enabled() ? next() : res.status(404).json({ error: 'Arranging this tab is not available yet' })));
    const gate = (req, res, next) => {
        const device = String(req.query.device || '');
        if (!DEVICES.includes(device)) return res.status(400).json({ error: 'Say which device: phone, tablet or computer' });
        req.arrange = { device, token: tokenOf(req) };
        if (!req.arrange.token) return res.status(401).json({ error: 'Sign in again to arrange this tab' });
        next();
    };
    const network = async (req, method, suffix, body, ms = answerMs) => {
        const url = `${String(networkUrl()).replace(/\/+$/, '')}/api/v1/me/layouts/${SURFACE}${suffix}?device=${req.arrange.device}`;
        const r = await fetchImpl(url, { method, signal: AbortSignal.timeout(ms),
            headers: { Authorization: `Bearer ${req.arrange.token}`, Accept: 'application/json', ...(body ? { 'Content-Type': 'application/json' } : {}) },
            ...(body ? { body: JSON.stringify(body) } : {}) });
        return { status: r.status, out: r.status === 204 ? null : await r.json().catch(() => null) };
    };
    const failed = (res, r) => res.status(r.status >= 500 ? 502 : r.status)
        .json({ error: (r.out && (r.out.detail || r.out.error)) || 'OpenVibe.Network could not do that; try again' });
    const unreachable = (res) => { if (!res.headersSent) res.status(502).json({ error: 'OpenVibe.Network did not answer; try again' }); };
    /**
     * A write in its line: the caller hears `answer(r)` (or 502) within answerMs, and the line stays held until Network
     * has answered (up to holdMs), so the next write cannot reach Network before this one is done there.
     */
    const written = async (res, call, answer) => {
        let timer = null, out = null;
        const settled = call.then((r) => { out = { r }; }, () => { out = { failed: true }; });
        await Promise.race([settled, new Promise((resolve) => { timer = setTimeout(resolve, answerMs); })]);
        clearTimeout(timer);
        if (!out || out.failed) unreachable(res); else answer(out.r);
        await settled;
    };

    router.get(path, auth, gate, async (req, res) => {
        // Never cached, the default included: a browser holding a copy locks it while a Save to the same URL is on its
        // way, so the read after a reload waited for that Save (Chrome's cache lock, up to 20 seconds).
        res.set('Cache-Control', 'private, no-store');
        try {
            const r = await network(req, 'GET', '');
            if (r.status === 404) return res.json({ catalog: CATALOG, layout: null });
            if (r.status !== 200) return failed(res, r);
            // A 200 whose body could not be read (cut off) or is not a layout is not "nothing saved": answering null drew
            // the default over the person's arrangement and offered Arrange on it, where a Save replaces what they have.
            const layout = r.out && typeof r.out === 'object' ? (r.out.layout || r.out) : null;
            if (!layout || typeof layout !== 'object' || Array.isArray(layout) || !Array.isArray(layout.parts)) {
                return res.status(502).json({ error: 'OpenVibe.Network\'s answer could not be read; try again' });
            }
            res.json({ catalog: CATALOG, layout });
        } catch { unreachable(res); }
    });
    router.put(path, auth, express.json({ limit: '32kb' }), gate, async (req, res) => {
        const layout = req.body && req.body.layout;
        const v = uiLayout.validate(CATALOG, layout);
        if (!v.ok) return res.status(422).json({ error: v.reasons[0], reasons: v.reasons });
        if (layout.device !== req.arrange.device) return res.status(422).json({ error: `This layout is for a ${layout.device}.` });
        await inOrder(req, res, () => written(res, network(req, 'PUT', '', { catalog: CATALOG, layout }, holdMs), (r) => {
            if (r.status !== 200) return failed(res, r);
            res.json(r.out);
        }));
    });
    router.post(`${path}/reset`, auth, express.json({ limit: '4kb' }), gate, async (req, res) => {
        await inOrder(req, res, () => written(res, network(req, 'POST', '/reset', undefined, holdMs), (r) => {
            if (r.status !== 204 && r.status !== 404) return failed(res, r);
            res.status(204).end();
        }));
    });
    return router;
}

module.exports = { createArrangeRouter, CATALOG, SURFACE };
