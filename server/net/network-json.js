'use strict';
/**
 * Network's internal JSON client, with Live's service token for each call (server/net/network-principal.js).
 *
 * The sharing system (openvibe-sdk/share) needs Network twice: to turn a name into a person and to resolve people for
 * display. One client for both, so a test that answers Network's lookups locally (agent streams, the Rundown) changes
 * one place.
 */
let override = null;

/** Tests and a restore drill: answer Network's calls locally. */
function _setNetwork(client) { override = client || null; }

/** The client: one call, one service token, a timeout, and the status on the error. */
function client() {
    if (override) return override;
    const principal = require('./network-principal');
    const base = String(process.env.OV_NETWORK_INTERNAL_URL || 'http://127.0.0.1:4000').replace(/\/+$/, '');
    return {
        async json({ path, method = 'GET', query, json, timeoutMs = 15_000, expectedStatus }) {
            const q = query ? `?${new URLSearchParams(query)}` : '';
            const send = async () => fetch(`${base}${path}${q}`, {
                method,
                headers: { 'Content-Type': 'application/json', ...await principal.headersFor(path) },
                ...(json === undefined ? {} : { body: JSON.stringify(json) }),
                signal: AbortSignal.timeout(timeoutMs), cache: 'no-store', redirect: 'error',
            });
            let res = await send();
            if (res.status === 401 && method === 'GET') {
                principal.tokenRejected('401');
                res = await send();
            }
            if (!res.ok || (expectedStatus != null && res.status !== expectedStatus)) {
                const err = new Error(`Network ${path} answered ${res.status}`);
                err.status = res.status;
                throw err;
            }
            return await res.json();
        },
    };
}

module.exports = { client, _setNetwork };
