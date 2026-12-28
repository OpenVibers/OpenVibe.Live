'use strict';
const assert = require('node:assert/strict');
const ai = require('../server/ai/ai-service');
const principal = require('../server/net/network-principal');

const success = [200, {run:{status:'succeeded', output:{overview:'fixture'}}}];
const floor = [200, {run:{status:'failed', error:{code:'policy.floor_refused', rule:'fixture_rule'}}}];
const refusal = status => [status, {code:'fixture.request_refused'}];

async function main() {
    const send = global.fetch, auth = principal.serviceHeaders, invalidate = principal.invalidate;
    try {
        for (const {wire, dispatch, admitted, rules, noAuth, blocked, successExpected} of [
            {wire:[refusal(401), success], dispatch:2, admitted:[], rules:[], successExpected:true},
            {wire:[refusal(401), refusal(401)], dispatch:2, admitted:[401], rules:[]},
            ...[402,403,429].map(status => ({wire:[refusal(status)], dispatch:1, admitted:[status], rules:[]})),
            {wire:[floor], dispatch:1, admitted:[], rules:['fixture_rule']},
            {wire:[refusal(401), new Error('fixture disconnect')], dispatch:2, admitted:[], rules:[]},
            {wire:[refusal(401)], dispatch:1, admitted:[401], rules:[], noAuth:2},
            {wire:[refusal(401)], dispatch:1, admitted:[401], rules:[], blocked:2},
            {wire:[], dispatch:0, admitted:[], rules:[], noAuth:1},
        ]) {
            const actual = {dispatch:0, admitted:[], rules:[], unsent:0};
            let authAttempts = 0, guards = 0;
            principal.serviceHeaders = async () => {
                if (++authAttempts === noAuth) throw Error('fixture no auth');
                return {};
            };
            principal.invalidate = () => {};
            global.fetch = async (url, opts) => {
                assert.equal(new URL(url).hostname, '127.0.0.1');
                assert.equal(opts.method, 'POST');
                const item = wire.shift();
                if (item instanceof Error) throw item;
                return new Response(JSON.stringify(item[1]), {status:item[0]});
            };
            const output = await ai.structured('live.streamer.overview', {}, {
                guard: async () => ++guards !== blocked,
                onDispatch: () => { actual.dispatch++; },
                onUnsent: () => { actual.unsent++; },
                onAdmissionRefused: status => actual.admitted.push(status),
                onRefused: rule => actual.rules.push(rule),
            });
            assert.deepEqual(actual, {dispatch, admitted, rules, unsent:noAuth === 1 ? 1 : 0});
            assert.equal(!!output, !!successExpected);
            assert.equal(wire.length, 0);
        }
    } finally { global.fetch = send; principal.serviceHeaders = auth; principal.invalidate = invalidate; }
}
main().then(() => console.log('✓ admission refusal and terminal workflow floor are distinct through token refresh, quota and lost replies')).catch(err=>{ console.error(err); process.exitCode=1; });
