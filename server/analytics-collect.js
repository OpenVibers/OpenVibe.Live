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
const { within } = require('openvibe-sdk/service');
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

const VIDEO_REDIRECTS = new Set(['/vod/:id', '/vods/:id', '/clip/:id', '/clips/:id']);

// Express supplies static route patterns, not resolved params. Media's mounted routers need
// their fixed prefix, and video-handover's trailing-slash aliases share one pattern each.
function liveRouteTemplate(req) {
    const raw = String((req && (req.originalUrl || req.url)) || '').split('?', 1)[0];
    const route = req?.route?.path;
    const mount = /^\/api\/(vods|clips)(?:\/|$)/i.exec(raw);
    if (mount) {
        if (typeof route !== 'string' || !route.startsWith('/')) return null;
        const prefix = mount[1].toLowerCase() === 'vods' ? '/api/vods' : '/api/clips';
        return route === '/' ? prefix : prefix + route;
    }
    if (Array.isArray(route) && VIDEO_REDIRECTS.has(route[0])) return route[0];
    if (raw.startsWith('/@')) return '/@:handle';
    // Let the SDK use other matched patterns, including /p/:slug/raw and /p/:slug/screenshot.
    return undefined;
}

// Start the best-effort send after HTTP drain, in parallel with required close steps.
// Its 250 ms budget is also bounded by the original shutdown deadline, with time
// left for gracefulStop to report a clean exit after the required steps finish.
function withAnalyticsFlush(getCollector, closeSteps, { shutdownDeadline, log = console }) {
    const flushMs = 250;
    const exitReserveMs = 50;
    let done;
    let flushUntil;
    return [
        () => {
            const now = performance.now();
            if (shutdownDeadline() - now <= exitReserveMs) return;
            const collector = getCollector();
            if (collector) {
                flushUntil = now + flushMs;
                done = Promise.resolve().then(() => collector.stop()).catch((err) => {
                    log.error('[Analytics] P1 collector shutdown:', err);
                });
            }
        },
        ...closeSteps,
        () => {
            if (!done) return;
            const waitMs = Math.floor(Math.min(flushUntil, shutdownDeadline() - exitReserveMs) - performance.now());
            if (waitMs > 0) return within(waitMs, done);
        },
    ];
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

module.exports = { createAnalyticsCollector, liveRouteTemplate, trustedClientIp, withAnalyticsFlush };
