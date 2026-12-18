'use strict';
/**
 * Live as a receiver of service tokens (roadmap Wave 6).
 *
 * guard(capability) checks a Network client-credentials token (RS256, contract
 * identity.service-token-claims@1) for audience openvibe.live on Live's own internal routes —
 * today the ones OpenVibe.Chat calls (/internal/chat-context/*, /internal/chat-effects/*). The
 * token is verified by openvibe-sdk/auth verifyServiceToken (the pinned contracts rules, the key the
 * token's kid names) with the same Network keys Live verifies user JWTs with.
 *
 * The capability ids are registered in openvibe-contracts (checked with capabilities.check()); an
 * id the pinned registry does not know yet is checked as a plain grant with capabilities.grants()
 * until the pin moves. Loopback only: anything that came through nginx is refused. X-Internal-Key is
 * gone (plan T2): every internal route is guard(capability).
 */
const contracts = require('openvibe-contracts');
const { verifyServiceToken } = require('openvibe-sdk/auth');
const { networkVerifyOptions, getNetworkIssuer } = require('../auth/auth');

const { capabilities, http } = contracts;

/** The request came through nginx or Cloudflare: nginx adds X-Forwarded-For / X-Real-IP to everything from outside
 *  (Cloudflare adds CF-Connecting-IP), and loopback callers never send them. Internal routes refuse such a request. */
function viaProxy(req) {
    const h = (req && req.headers) || {};
    return !!(h['x-forwarded-for'] || h['x-real-ip'] || h['cf-connecting-ip']);
}

const AUDIENCE = 'openvibe.live';

function guard(capability, { checkClaims = null } = {}) {
    const registered = !!capabilities.get(capability);
    return function liveServiceGuard(req, res, next) {
        check(req, res, next).catch(next);
    };
    async function check(req, res, next) {
        const ctx = http.requestContext(req.headers);
        if (viaProxy(req)) return http.sendProblem(res, 403, 'capability.denied', { detail: 'internal routes are loopback-only', ctx });
        const auth = String(req.headers.authorization || '');
        if (!auth.startsWith('Bearer ')) return http.sendProblem(res, 401, 'token.missing', { detail: 'no service token', ctx });
        const r = await verifyServiceToken(auth.slice(7).trim(), { ...networkVerifyOptions(), issuer: getNetworkIssuer(), audience: AUDIENCE, contracts });
        if (!r.ok && r.code === 'token.unavailable') return http.sendProblem(res, 503, 'identity.unavailable', { detail: 'the Network signing key is not loaded', ctx });
        if (!r.ok) return http.sendProblem(res, 401, r.code, { detail: r.reason, ctx });
        const c = registered
            ? capabilities.check(r.claims, capability)
            : (capabilities.grants(r.claims.cap, capability) ? { allowed: true } : { allowed: false, code: 'capability.denied', reason: `${capability} not granted` });
        if (!c.allowed) return http.sendProblem(res, 403, c.code || 'capability.denied', { detail: c.reason, ctx });
        // Some internal routes deliberately allow only one non-delegated service.
        // Check its signed claims here, not at a module after they are projected.
        if (checkClaims && !checkClaims(r.claims)) return http.sendProblem(res, 403, 'capability.denied', { detail: 'service principal not allowed', ctx });
        req.principal = { sub: r.claims.sub, cap: r.claims.cap, jti: r.claims.jti };
        next();
    }
}

module.exports = { guard, viaProxy, AUDIENCE };
