'use strict';
/**
 * Which network a streamer broadcasts from (12-13, the owner: "use our open vibe tools … IP … to get some more insights
 * … so that we can make sure it's really good across all operating systems and devices"). The studio's go-live and
 * away reports (/api/streams/diag-log) add the network's ASN, its name and the country, so a pattern (one mobile
 * carrier, one country) shows across streamers.
 *
 * The answer comes from OpenVibe.Tools' IP tool with source offline: IPinfo Lite's database on our own machine
 * (Tools server/net/ip-lite.js), over loopback, so the address is sent to no outside service. Nothing here keeps or
 * logs an address: the log gets the network, and a lookup is remembered in memory for six hours by address only to
 * spare Tools the same question.
 *
 *   networkOf(ip) → Promise<{ asn, as_name, cc } | null>   (never throws; null when unknown or Tools is away)
 *   describe(n)  → 'asn=AS55836 net="Reliance Jio Infocomm Limited" ip_cc=IN' | ''
 */
const net = require('net');

const TTL_MS = 6 * 60 * 60 * 1000;
const MAX = 2000;
const TIMEOUT_MS = 1500;
const cache = new Map();   // ip → { at, v }

function toolsUrl() {
    const fallback = process.env.NODE_ENV === 'test' ? 'http://127.0.0.1:9' : 'http://127.0.0.1:4001';
    return String(process.env.TOOLS_INTERNAL_URL || fallback).replace(/\/+$/, '');
}

/** The address the request came from (Cloudflare's header first), or '' when there is none that is an address. */
function addressOf(req) {
    const raw = String((req.headers && req.headers['cf-connecting-ip']) || req.ip || '').trim().replace(/^::ffff:(?=\d+\.)/, '');
    return net.isIP(raw) ? raw : '';
}

function isPrivate(ip) {
    return /^(10\.|127\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|169\.254\.|::1$|f[cd][0-9a-f]{2}:|fe80:)/i.test(ip);
}

async function networkOf(ip, o = {}) {
    ip = String(ip || '').trim();
    if (!net.isIP(ip) || isPrivate(ip)) return null;
    const now = (o.now || Date.now)();
    const hit = cache.get(ip);
    if (hit && now - hit.at < TTL_MS) return hit.v;
    let v = null;
    try {
        const r = await (o.fetch || fetch)(`${toolsUrl()}/api/v1/tools/ip/run`, {
            method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json' },
            body: JSON.stringify({ input: { target: ip, source: 'offline' } }), signal: AbortSignal.timeout(TIMEOUT_MS),
        });
        const j = r.ok ? await r.json() : null;
        // A tool run answers { state, tool, result: { data } } (Tools' run API).
        const d = j && ((j.result && j.result.data) || j.data || null);
        if (d && d.network && (d.network.as || (d.geo && d.geo.countryCode))) {
            v = { asn: /^AS\d+$/.test(String(d.network.as || '')) ? d.network.as : null, as_name: d.network.asname ? String(d.network.asname).slice(0, 80) : null, cc: d.geo && /^[A-Z]{2}$/.test(String(d.geo.countryCode || '')) ? d.geo.countryCode : null };
        }
    } catch { v = null; }
    if (cache.size >= MAX) cache.delete(cache.keys().next().value);
    cache.set(ip, { at: now, v });
    return v;
}

function describe(n) {
    if (!n) return '';
    return [n.asn ? `asn=${n.asn}` : '', n.as_name ? `net="${n.as_name.replace(/["\r\n]/g, '')}"` : '', n.cc ? `ip_cc=${n.cc}` : ''].filter(Boolean).join(' ');
}

module.exports = { networkOf, describe, addressOf, _cache: cache };
