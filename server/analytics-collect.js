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

function createAnalyticsCollector({ config, fetchImpl, log = console, env = process.env } = {}) {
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

module.exports = { createAnalyticsCollector };
