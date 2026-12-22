'use strict';
/**
 * The dashboard's Overlays tab as a surface a person may arrange (plan card 51, UX-02): its cards are the parts of
 * the ui.surface@1 catalog `live.overlays`, and the person's ui.layout@1 for it is kept in their OpenVibe.Network
 * account, one per device class (Network's /api/v1/me/layouts, the same store Bot's controls use).
 *
 *   GET  /api/me/arrange/live.overlays?device=phone|tablet|computer   { catalog, layout }  (layout null: the default)
 *   PUT  /api/me/arrange/live.overlays?device=…   { layout }           Network's saved layout
 *   POST /api/me/arrange/live.overlays/reset?device=…                  204: the default again on that device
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
const IDS = ['guide', 'chat', 'viewers', 'alerts', 'scenes'];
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
        card('alerts', 'Alerts'), card('scenes', 'Starting, break and ending screens')],
});

const enabled = () => process.env.LIVE_ARRANGE_OVERLAYS === '1';

function createArrangeRouter({ auth = requireAuth, fetchImpl = (...a) => globalThis.fetch(...a),
    networkUrl = () => require('../config').openvibeToolsInternalUrl || 'http://127.0.0.1:4000' } = {}) {
    const router = express.Router();
    const path = `/${SURFACE}`;
    router.use(path, (req, res, next) => (enabled() ? next() : res.status(404).json({ error: 'Arranging this tab is not available yet' })));
    const gate = (req, res, next) => {
        const device = String(req.query.device || '');
        if (!DEVICES.includes(device)) return res.status(400).json({ error: 'Say which device: phone, tablet or computer' });
        req.arrange = { device, token: req.authSource === 'network' ? verifiedNetworkToken(req) : null };
        if (!req.arrange.token) return res.status(401).json({ error: 'Sign in again to arrange this tab' });
        next();
    };
    const network = async (req, method, suffix, body) => {
        const url = `${String(networkUrl()).replace(/\/+$/, '')}/api/v1/me/layouts/${SURFACE}${suffix}?device=${req.arrange.device}`;
        const r = await fetchImpl(url, { method, signal: AbortSignal.timeout(8000),
            headers: { Authorization: `Bearer ${req.arrange.token}`, Accept: 'application/json', ...(body ? { 'Content-Type': 'application/json' } : {}) },
            ...(body ? { body: JSON.stringify(body) } : {}) });
        return { status: r.status, out: r.status === 204 ? null : await r.json().catch(() => null) };
    };
    const failed = (res, r) => res.status(r.status >= 500 ? 502 : r.status)
        .json({ error: (r.out && (r.out.detail || r.out.error)) || 'OpenVibe.Network could not do that; try again' });
    const unreachable = (res) => res.status(502).json({ error: 'OpenVibe.Network did not answer; try again' });

    router.get(path, auth, gate, async (req, res) => {
        try {
            const r = await network(req, 'GET', '');
            if (r.status === 404) return res.json({ catalog: CATALOG, layout: null });
            if (r.status !== 200) return failed(res, r);
            res.set('Cache-Control', 'private, no-store').json({ catalog: CATALOG, layout: r.out && (r.out.layout || r.out) });
        } catch { unreachable(res); }
    });
    router.put(path, auth, express.json({ limit: '32kb' }), gate, async (req, res) => {
        const layout = req.body && req.body.layout;
        const v = uiLayout.validate(CATALOG, layout);
        if (!v.ok) return res.status(422).json({ error: v.reasons[0], reasons: v.reasons });
        if (layout.device !== req.arrange.device) return res.status(422).json({ error: `This layout is for a ${layout.device}.` });
        try {
            const r = await network(req, 'PUT', '', { catalog: CATALOG, layout });
            if (r.status !== 200) return failed(res, r);
            res.json(r.out);
        } catch { unreachable(res); }
    });
    router.post(`${path}/reset`, auth, gate, async (req, res) => {
        try {
            const r = await network(req, 'POST', '/reset');
            if (r.status !== 204 && r.status !== 404) return failed(res, r);
            res.status(204).end();
        } catch { unreachable(res); }
    });
    return router;
}

module.exports = { createArrangeRouter, CATALOG, SURFACE };
