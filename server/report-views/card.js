'use strict';

/**
 * GET /api/v1/views/card: the creator's share card on Live's dashboard (plan card 56, W3-USAGE-01). It is the card
 * OpenVibe.Report draws on /views (Report #497, #509), rounded down the same way, and it points to Report.
 *
 * Off unless LIVE_DASHBOARD_SHARE_CARD=1. Switched off, it answers { card: null } and asks nothing.
 *
 * The numbers are Report's own /api/v1/views/me (openvibe-sdk/views report.me), read with the person's own Network
 * session token from the Authorization header. Never a cookie (another site can make a browser send that), never an
 * hbt_ API token (a bot is not the creator), never Live's service token. Only rounded words leave this route:
 * "12K+", "300+", "Under 10". There is no exact count, item, site, crawler or viewer in it. Nothing is cached, because
 * a real count must never be served again to anyone, and every answer is private, no-store.
 *
 * Report down, late or refusing is "try again" (503), never a card of zeros. A count Report did not send is left off
 * the card, and with nothing above zero there is no card at all (Report's rules).
 */
const express = require('express');
const views = require('openvibe-sdk/views');

const DAYS = 30;               // Report's /views opens on 30 days, so "See all" shows the same window
const TIMEOUT_MS = 4000;
const BEARER_RE = /^Bearer [A-Za-z0-9._~+/=-]{10,4096}$/;
const REPORT_PUBLIC = 'https://openvibe.report';

const enabled = () => process.env.LIVE_DASHBOARD_SHARE_CARD === '1';
const reportBase = () => String(process.env.OV_REPORT_INTERNAL_URL || process.env.OV_REPORT_URL || 'http://127.0.0.1:5080').replace(/\/+$/, '');
const num = (v) => (v == null || v === '' || typeof v === 'boolean' || !Number.isFinite(Number(v)) ? null : Number(v));

/** Rounded down to one significant figure under 1,000 and two above: 347 → 300, 1,234 → 1.2K. Never above the real
 * number, so "+" (at least) is always true. */
function roughDown(n) {
    const whole = Math.floor(n);
    const keep = whole < 1000 ? 1 : 2;
    const step = 10 ** Math.max(0, String(whole).length - keep);
    const x = Math.floor(whole / step) * step;
    const short = (d, unit) => `${String(Math.floor((x / d) * 10) / 10).replace(/\.0$/, '')}${unit}`;
    return x >= 1e9 ? short(1e9, 'B') : x >= 1e6 ? short(1e6, 'M') : x >= 1e3 ? short(1e3, 'K') : String(x);
}

/** A count as the card says it: below 10 is "Under 10", so a card never tells that one or two people watched. */
function roughCount(v) {
    const n = num(v);
    if (n == null || n < 0) return null;
    return n < 10 ? 'Under 10' : `${roughDown(n)}+`;
}

/** Watch time in whole hours, rounded down the same way. */
function roughHours(seconds) {
    const s = num(seconds);
    if (s == null || s < 0) return null;
    return s < 3600 ? 'Under 1' : `${roughDown(s / 3600)}+`;
}

/** The card from Report's document, or null when it has nothing to share. */
function cardOf(doc, { name = '' } = {}) {
    const t = doc && doc.totals && typeof doc.totals === 'object' ? doc.totals : {};
    if (!['views', 'watched', 'watch_seconds'].some((key) => num(t[key]) > 0)) return null;
    const who = String(name || '').trim().slice(0, 80);
    const figures = [
        ['Public views', roughCount(t.views), 'public views'],
        ['Watched', roughCount(t.watched), 'watched'],
        ['Hours watched', roughHours(t.watch_seconds), 'hours watched'],
    ].filter(([, v]) => v);
    const said = ([, v, words]) => `${v.replace(/^Under/, 'under')} ${v === 'Under 1' ? 'hour watched' : words}`;
    return {
        who: who || 'Views on OpenVibe',
        period: `Last ${DAYS} days on OpenVibe`,
        figures: figures.map(([label, value]) => ({ label, value })),
        share: {
            title: who ? `${who}'s views on OpenVibe` : 'Views on OpenVibe',
            text: `${who ? `${who}, last` : 'Last'} ${DAYS} days on OpenVibe: ${figures.map(said).join(', ')}.`,
            // Report's signed-out page: never the creator's private one.
            url: `${REPORT_PUBLIC}/views`,
        },
        report_url: `${REPORT_PUBLIC}/views?days=${DAYS}`,
    };
}

function createViewsCard({ requireAuth = require('../auth/auth').requireAuth, fetchImpl = globalThis.fetch, baseUrl, timeoutMs = TIMEOUT_MS, log = console } = {}) {
    const router = express.Router();
    const nocache = (req, res, next) => {
        res.set('Cache-Control', 'private, no-store');
        res.set('Vary', 'Authorization');
        next();
    };
    router.get('/card', nocache, (req, res, next) => {
        if (!enabled()) return res.json({ card: null });
        return next();
    }, (req, res, next) => {
        if (!BEARER_RE.test(String(req.get('authorization') || ''))) return res.status(401).json({ error: 'Sign in to see your share card' });
        return next();
    }, requireAuth, async (req, res) => {
        if (req.authSource !== 'network' || !req.user) return res.status(403).json({ error: 'Only your own sign-in can read your share card' });
        const token = String(req.get('authorization')).slice(7);
        const ctrl = new AbortController();
        const timer = setTimeout(() => ctrl.abort(), timeoutMs);
        let doc;
        try {
            doc = await views.report.me({ token, days: DAYS, fetchImpl, baseUrl: baseUrl || reportBase(), signal: ctrl.signal });
        } catch (err) {
            log.warn(`[views-card] Report did not answer: ${(err && (err.code || err.status)) || 'error'}`);
            return res.status(503).json({ error: 'Your views did not load. Try again in a minute.' });
        } finally {
            clearTimeout(timer);
        }
        return res.json({ card: cardOf(doc, { name: req.user.display_name || req.user.username }) });
    });
    return router;
}

module.exports = { createViewsCard, cardOf, roughCount, roughHours, DAYS };
