'use strict';

/**
 * Server request analytics (plan-analytics-1219 P1): Live's requests counted by
 * openvibe-sdk/analytics collect() and delivered to Network's P1 ingest
 * (POST /api/v1/analytics/ingest, the network.analytics.ingest cap), like IndexNow:
 * env-gated and created once at boot. Unset ANALYTICS_INGEST_URL (tests, drills, not yet
 * turned on) → null and nothing is mounted. Configured but half-set (no 32-byte
 * ANALYTICS_VISITOR_KEY, or no OV_OAUTH_CLIENT_SECRET for the service token) → null with
 * one warning: a service must never fail to boot over counting. The collector itself
 * never throws into a request, hashes visitors with the daily-rotating key (never a raw
 * address) and names no account on its own. Live's own ADR-021 analytics stay mounted
 * alongside; switching /stats to the shared counts is Claude's later step, and turning
 * this on for real needs the ingest grant for Live's principal in Network's deployment
 * config, then the env here.
 */
const { collect } = require('openvibe-sdk/analytics');
const { serviceAuth } = require('openvibe-contracts');
const drill = require('./drill');

/** Live's trusted client address behind nginx/Cloudflare (the chain view-beacon and friends use). */
function trustedClientIp(req) {
    const h = (req && req.headers) || {};
    const first = (v) => (Array.isArray(v) ? v[0] : v);
    const xff = first(h['x-forwarded-for']);
    return first(h['cf-connecting-ip'])
        || (typeof xff === 'string' ? xff.split(',')[0].trim() : '')
        || first(h['x-real-ip'])
        || (req && req.ip) || '';
}

/**
 * Distinct route templates for Live's detail pages. The watch redirects mount as
 * /vod/:id, /vods/:id, /clip/:id, /clips/:id (server/web/video-handover.js) and the API
 * detail reads as /api/vods/:id, /api/clips/:id behind mounted routers whose relative
 * path is a bare `/:id`, so req.route.path alone merges clips and VODs (or drops the
 * redirect routes). The concrete first segments keep all six apart while still naming
 * no resolved identifier (templates carry :id/:handle/:slug, never the value).
 */
function liveRouteTemplate(req) {
    const raw = String((req && (req.originalUrl || req.url)) || '').split('?', 1)[0];
    const seg = raw.split('/').filter(Boolean);
    if (!seg.length) return '/';
    if (seg[0] === 'vod' && seg[1]) return '/vod/:id';
    if (seg[0] === 'vods' && seg[1]) return '/vods/:id';
    if (seg[0] === 'clip' && seg[1]) return '/clip/:id';
    if (seg[0] === 'clips' && seg[1]) return '/clips/:id';
    if (seg[0] === 'api' && (seg[1] === 'vods' || seg[1] === 'clips') && seg[2]) {
        const rest = seg.slice(3, 6).filter((s) => /^[\w.-]+$/.test(s));
        return `/api/${seg[1]}/:id${rest.length ? `/${rest.join('/')}` : ''}`;
    }
    if (seg[0] === 'p' && seg[1]) return '/p/:slug';
    if (seg[0].startsWith('@')) return '/@:handle';
    return undefined;
}

function createAnalyticsCollector({ config, fetchImpl, log = console, env = process.env } = {}) {
    // A restore drill does no background work at all (server/drill.js): not even a timer,
    // however the copied production env is set.
    if (drill.parse(env.LIVE_DRILL)) return null;
    const ingestUrl = env.ANALYTICS_INGEST_URL || '';
    if (!ingestUrl) return null;
    try {
        const clientSecret = env.OV_OAUTH_CLIENT_SECRET || '';
        const networkInternalUrl = (env.OV_NETWORK_INTERNAL_URL || 'http://127.0.0.1:4000').replace(/\/+$/, '');
        if (!clientSecret) throw new Error('Live has no service secret (OV_OAUTH_CLIENT_SECRET), so analytics cannot be sent');
        const tokens = serviceAuth.createTokenClient({
            tokenUrl: `${networkInternalUrl}/oauth/token`, clientId: env.OV_OAUTH_CLIENT_ID || 'live',
            clientSecret, audience: 'openvibe.network', scope: 'network.analytics.ingest', fetchImpl,
        });
        let site = 'openvibe.live';
        try { site = new URL(config.baseUrl).hostname || site; } catch { /* keep the canonical Live host */ }
        return collect({
            ingestUrl, site, fetch: fetchImpl,
            visitorKey: env.ANALYTICS_VISITOR_KEY,
            clientIp: trustedClientIp,
            describeRequest: (req) => { const route = liveRouteTemplate(req); return route === undefined ? {} : { route }; },
            getServiceToken: async () => {
                const headers = await tokens.authHeaders();
                const m = /^Bearer (.+)$/.exec(headers.Authorization || '');
                if (!m) throw new Error('analytics service token unavailable');
                return m[1];
            },
        });
    } catch (e) {
        log.warn(`[Analytics] P1 collector off: ${e.message} (set ANALYTICS_INGEST_URL and a 32-byte ANALYTICS_VISITOR_KEY to turn it on)`);
        return null;
    }
}

module.exports = { createAnalyticsCollector, liveRouteTemplate, trustedClientIp };
