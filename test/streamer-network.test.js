/**
 * The network a streamer broadcasts from (server/streaming/streamer-network.js, 12-13): the studio's reports
 * (/api/streams/diag-log) add the ASN, its name and the country from OpenVibe.Tools' offline IP source over loopback,
 * so patterns across carriers and countries show, and the address goes to no outside service and into no log.
 *
 *   node test/streamer-network.test.js
 */
'use strict';
const assert = require('assert');
const fs = require('fs');
const path = require('path');

process.env.TOOLS_INTERNAL_URL = 'http://127.0.0.1:4001/';
const sn = require('../server/streaming/streamer-network');

(async () => {
    const asked = [];
    // The shape Tools' run API answers with (checked against openvibe.tools 12-13): { state, tool, result: { data } }.
    let answer = { ok: true, json: async () => ({ state: 'succeeded', tool: 'ip', result: { data: { ip: '49.36.1.2', source: 'offline', network: { as: 'AS55836', asname: 'Reliance "Jio" Infocomm Limited', domain: 'jio.com' }, geo: { countryCode: 'IN' } } } }) };
    const fetch = async (url, o) => { asked.push([url, o.method, JSON.parse(o.body)]); return answer; };

    // Tools is asked once, with the offline source, over loopback.
    const n = await sn.networkOf('49.36.1.2', { fetch });
    assert.deepStrictEqual(n, { asn: 'AS55836', as_name: 'Reliance "Jio" Infocomm Limited', cc: 'IN' });
    assert.deepStrictEqual(asked, [['http://127.0.0.1:4001/api/v1/tools/ip/run', 'POST', { input: { target: '49.36.1.2', source: 'offline' } }]]);
    assert.strictEqual(sn.describe(n), 'asn=AS55836 net="Reliance Jio Infocomm Limited" ip_cc=IN', 'quotes never break the log line');

    // The same address again within six hours: remembered, Tools not asked.
    await sn.networkOf('49.36.1.2', { fetch });
    assert.strictEqual(asked.length, 1);
    await sn.networkOf('49.36.1.2', { fetch, now: () => Date.now() + 7 * 60 * 60 * 1000 });
    assert.strictEqual(asked.length, 2, 'asked again after six hours');

    // A private address or not an address: nobody is asked.
    for (const ip of ['10.0.0.5', '192.168.1.9', '127.0.0.1', '::1', 'unknown', '']) assert.strictEqual(await sn.networkOf(ip, { fetch }), null, ip);
    assert.strictEqual(asked.length, 2);

    // Tools away, or not loaded yet: nothing, and never a throw.
    assert.strictEqual(await sn.networkOf('8.8.8.8', { fetch: async () => { throw new Error('ECONNREFUSED'); } }), null);
    answer = { ok: false, json: async () => ({ ok: false, error: 'The offline IP database is not loaded on this machine yet' }) };
    assert.strictEqual(await sn.networkOf('1.1.1.1', { fetch }), null);
    // A strange answer keeps only what has the right shape.
    answer = { ok: true, json: async () => ({ state: 'succeeded', result: { data: { network: { as: 'drop table', asname: 'x'.repeat(200) }, geo: { countryCode: 'india' } } } }) };
    assert.deepStrictEqual(await sn.networkOf('9.9.9.9', { fetch }), { asn: null, as_name: 'x'.repeat(80), cc: null });
    assert.strictEqual(sn.describe(null), '');

    // The address of a request: Cloudflare's header first, an IPv4-mapped address as IPv4, anything else none.
    assert.strictEqual(sn.addressOf({ headers: { 'cf-connecting-ip': '49.36.1.2' }, ip: '127.0.0.1' }), '49.36.1.2');
    assert.strictEqual(sn.addressOf({ headers: {}, ip: '::ffff:49.36.1.2' }), '49.36.1.2');
    assert.strictEqual(sn.addressOf({ headers: { 'cf-connecting-ip': 'nonsense' } }), '');

    // The route: the answer is sent first, the line logged after the lookup, the network just before the user agent,
    // and the route itself never names an address (the module does the looking up).
    const routes = fs.readFileSync(path.join(__dirname, '..', 'server', 'streaming', 'routes.js'), 'utf8');
    const start = routes.indexOf("router.post('/diag-log'");
    const diag = routes.slice(start, routes.indexOf('\n});', start));
    assert.ok(/res\.json\(\{ ok: true \}\);\s*\n\s*const streamerNetwork = require\('\.\/streamer-network'\);\s*\n\s*streamerNetwork\.networkOf\(streamerNetwork\.addressOf\(req\)\)\.then\(\(n\) => console\.warn\(line\(streamerNetwork\.describe\(n\)\)\), \(\) => console\.warn\(line\(''\)\)\);/.test(diag), 'answer, then look up, then log');
    assert.ok(diag.includes("${extra}${network ? ` ${network}` : ''} ua=${clip(b.ua, 160)}"), 'the network sits before ua=');
    assert.ok(!/req\.ip|x-forwarded-for|cf-connecting-ip|remoteAddress/i.test(diag), 'the route never reads an address itself');
    // The module never logs: no console call in it at all.
    const mod = fs.readFileSync(path.join(__dirname, '..', 'server', 'streaming', 'streamer-network.js'), 'utf8');
    assert.ok(!/console\./.test(mod), 'nothing in the module logs');
    console.log('streamer network: asked once over loopback with the offline source, remembered, never an address in the log');
})().catch((e) => { console.error(e); process.exit(1); });
