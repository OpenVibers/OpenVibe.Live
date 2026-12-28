'use strict';

// Live's AI goes to OpenVibe.AI as workflow runs with a service token for audience openvibe.ai (roadmap
// Wave 13; the only mode since WS-O task 2). Against a stub Network (token endpoint) and a stub AI service:
// off only with AI_SERVICE=off; structured workflows return their output; llm.complete()-shaped calls become
// passthrough runs of the workflow that owns the feature, attributed to the streamer; synthetic
// (stub-provider) answers, failed runs, quota refusals and an unreachable service are all "no
// answer" (null); a still-running run is polled; a rejected token is refreshed once.

const assert = require('assert');
const http = require('http');
const crypto = require('crypto');
const { serviceAuth } = require('openvibe-contracts');

process.env.OV_OAUTH_CLIENT_ID = 'live';
process.env.OV_OAUTH_CLIENT_SECRET = 'live-secret';
process.env.AI_SERVICE = 'off';

const keys = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
let tokenCalls = 0;
const calls = [];
const script = { next: [] };   // queued responses for the AI stub: { status, body } | function

const network = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
        tokenCalls++;
        const f = new URLSearchParams(raw);
        const now = Math.floor(Date.now() / 1000);
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ access_token: serviceAuth.signServiceToken({ iss: 'https://openvibe.network', sub: 'svc:live', actor_type: 'service', aud: [f.get('audience')], cap: ['ai.run.create', 'ai.run.read'], iat: now, exp: now + 300, jti: `tok_${tokenCalls}abcdefgh` }, keys.privateKey), expires_in: 300 }));
    });
});

const ai = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
        const auth = String(req.headers.authorization || '');
        const v = serviceAuth.verifyServiceToken(auth.slice(7), { publicKey: keys.publicKey, audience: 'openvibe.ai' });
        const body = raw ? JSON.parse(raw) : null;
        calls.push({ method: req.method, url: req.url, body, tokenOk: v.ok, jti: v.ok ? v.claims.jti : null });
        let out = script.next.shift() || { status: 500, body: { code: 'unscripted' } };
        if (typeof out === 'function') out = out(body, req);
        res.statusCode = out.status;
        res.setHeader('Content-Type', 'application/json');
        if (out.headers) for (const [k, val] of Object.entries(out.headers)) res.setHeader(k, val);
        res.end(JSON.stringify(out.body));
    });
});

const run = (over = {}) => ({ id: 'run_01JAB2C3D4E5F6G7H8J9K0MNPA', status: 'succeeded', synthetic: false, workflow: { key: 'live.translate', version: 1 }, output: { text: 'hello everyone', unchanged: false }, provenance: { model: 'gpt-5-nano', provider: 'shared' }, usage: { tokens_in: 30, tokens_out: 5, cost_usd: 0.0001 }, ...over });

(async () => {
    await new Promise((r) => network.listen(0, '127.0.0.1', r));
    await new Promise((r) => ai.listen(0, '127.0.0.1', r));
    process.env.OV_NETWORK_INTERNAL_URL = `http://127.0.0.1:${network.address().port}`;
    process.env.OV_AI_INTERNAL_URL = `http://127.0.0.1:${ai.address().port}`;
    const svc = require('../server/ai/ai-service');
    const metered = [];
    svc.setRecorder((r, m) => metered.push({ run: r.id, ...m }));

    // 0. AI_SERVICE=off (any case): nothing is sent, not even a token request. Unset, or the old "remote", is on.
    assert.strictEqual(svc.enabled(), false);
    assert.strictEqual(await svc.structured('live.translate', { text: 'x', to: 'en' }), null);
    assert.strictEqual(await svc.complete({ role: 'chat', user: 'x' }), null);
    process.env.AI_SERVICE = ' Off ';
    assert.strictEqual(svc.enabled(), false);
    assert.strictEqual(await svc.run('live.translate', { text: 'x' }), null);
    assert.strictEqual(calls.length, 0, 'AI off: no calls to OpenVibe.AI');
    assert.strictEqual(tokenCalls, 0, 'AI off: no token asked for');

    delete process.env.AI_SERVICE;
    assert.strictEqual(svc.enabled(), true, 'on unless AI_SERVICE=off');
    process.env.AI_SERVICE = 'remote';
    assert.strictEqual(svc.enabled(), true);

    // 1. A structured workflow: token for openvibe.ai, the run's output back, usage metered for the streamer.
    script.next.push({ status: 201, body: { run: run() } });
    const out = await svc.structured('live.translate', { text: 'みなさん', from: 'ja', to: 'en' }, { meter: { kind: 'translate', ownerUserId: 42 } });
    assert.deepStrictEqual(out, { text: 'hello everyone', unchanged: false });
    const c1 = calls.pop();
    assert.ok(c1.tokenOk, 'Live calls with a service token for audience openvibe.ai');
    assert.strictEqual(c1.method, 'POST');
    assert.match(c1.url, /^\/api\/v1\/runs\?wait=\d+$/);
    assert.strictEqual(c1.body.workflow, 'live.translate');
    assert.deepStrictEqual(c1.body.attribution, { service: 'live', type: 'user', id: '42' });
    assert.deepStrictEqual(metered.pop(), { run: run().id, kind: 'translate', ownerUserId: 42 });

    // 2. Synthetic (stub provider), failed runs, quota refusals and an unreachable service are "no answer".
    script.next.push({ status: 201, body: { run: run({ synthetic: true }) } });
    assert.strictEqual(await svc.structured('live.translate', { text: 'a b', to: 'en' }, { meter: { kind: 'translate' } }), null);
    assert.strictEqual(metered.length, 0, 'synthetic output is not metered');
    script.next.push({ status: 201, body: { run: run({ status: 'failed', output: null, error: { code: 'provider.unavailable' } }) } });
    assert.strictEqual(await svc.structured('live.translate', { text: 'a b', to: 'en' }), null);
    script.next.push({ status: 429, headers: { 'Retry-After': '30' }, body: { code: 'quota.exceeded', detail: 'quota exceeded' } });
    assert.strictEqual(await svc.structured('live.translate', { text: 'a b', to: 'en' }), null);
    const saved = process.env.OV_AI_INTERNAL_URL;
    process.env.OV_AI_INTERNAL_URL = 'http://127.0.0.1:1';
    assert.strictEqual(await svc.structured('live.translate', { text: 'a b', to: 'en' }), null);
    process.env.OV_AI_INTERNAL_URL = saved;

    // 3. Still running after the wait: poll the run until it finishes.
    script.next.push({ status: 202, body: { run: run({ status: 'running', output: null }) } });
    script.next.push({ status: 200, body: { run: run({ status: 'running', output: null }) } });
    script.next.push({ status: 200, body: { run: run() } });
    calls.length = 0;
    assert.deepStrictEqual(await svc.structured('live.translate', { text: 'a b', to: 'en' }, { waitMs: 5000 }), run().output);
    assert.deepStrictEqual(calls.map((c) => c.method), ['POST', 'GET', 'GET']);
    assert.strictEqual(calls[1].url, `/api/v1/runs/${run().id}`);

    // 4. A rejected token is refreshed once and the call retried.
    const before = tokenCalls;
    script.next.push({ status: 401, body: { code: 'token.expired' } });
    script.next.push({ status: 201, body: { run: run() } });
    calls.length = 0;
    assert.ok(await svc.structured('live.translate', { text: 'a b', to: 'en' }));
    assert.strictEqual(tokenCalls, before + 1, 'a new token was fetched');
    assert.notStrictEqual(calls[0].jti, calls[1].jti);

    // 5. llm.complete()-shaped calls: passthrough run of the owning workflow, llm.complete result shape back.
    script.next.push((body) => ({ status: 201, body: { run: run({ workflow: { key: body.workflow, version: 1 }, output: { text: '{"skip":true,"lines":[]}', json: { skip: true, lines: [] } }, provenance: { model: 'gpt-5' } }) } }));
    calls.length = 0;
    const r = await svc.complete({
        role: 'director', kind: 'ai_viewers_director', source: 'ai_viewers', ownerUserId: 7,
        system: [{ text: 'RULES', cache: true }, { text: '' }], user: 'plan now', json: { name: 'plan', schema: { type: 'object' }, strict: true }, maxTokens: 330, temperature: 0.9, cacheKey: 'chan:7',
    });
    const sent = calls[0].body;
    assert.strictEqual(sent.workflow, 'live.viewers.plan');
    assert.deepStrictEqual(sent.input.system, [{ text: 'RULES', cache: true }]);
    assert.strictEqual(sent.input.role, 'director');
    assert.strictEqual(sent.input.user, 'plan now');
    assert.strictEqual(sent.input.max_tokens, 330);
    assert.deepStrictEqual(sent.input.json.schema, { type: 'object' });
    assert.deepStrictEqual(sent.attribution, { service: 'live', type: 'user', id: '7' });
    assert.deepStrictEqual(r.json, { skip: true, lines: [] });
    assert.strictEqual(r.model, 'gpt-5');
    assert.deepStrictEqual(r.usage, { input: 30, output: 5, cached: 0 });
    assert.strictEqual(r.provider, 'openvibe-ai');
    assert.strictEqual(svc.workflowFor('something_new'), 'live.complete', 'unknown kinds still have a workflow');

    // A scheduled title admits exactly one provider run even when Live refreshes its service token or
    // the same durable key is delivered again. The request carries attribution, never owner impersonation.
    assert.ok(!Object.hasOwn(sent, 'idempotency_key'), 'existing unkeyed complete calls are unchanged');
    const stableKey = 'live.title.fixture:slot-42:revision-7';
    const opts = { role: 'chat', kind: 'golive_auto_title', ownerUserId: 42, user: 'fixture: night market',
        idempotencyKey: stableKey, maxTokens: 96 };
    const observedRuns = new Map();
    let providerCalls = 0;
    const keyedIngress = (body) => {
        // Model the documented AI ingress replay rule without invoking an actual provider.
        if (body.idempotency_key !== stableKey) return { status: 400, body: { code: 'fixture.missing_key' } };
        const old = observedRuns.get(stableKey);
        if (old) {
            assert.deepStrictEqual(body, old.request);
            return { status: 200, body: { run: old.run } };
        }
        providerCalls++;
        const accepted = run({ output: { text: 'night market' } });
        observedRuns.set(stableKey, { request: body, run: accepted });
        return { status: 201, body: { run: accepted } };
    };
    calls.length = 0;
    const tokensBeforeKeyed = tokenCalls;
    script.next.push({ status: 401, body: { code: 'token.expired' } }, keyedIngress, keyedIngress);
    const accepted = await svc.complete(opts);
    assert.ok(accepted, 'owner title is admitted with its persisted key');
    assert.strictEqual((await svc.complete(opts)).runId, accepted.runId);
    assert.strictEqual(providerCalls, 1, 'the fixture accepts one logical model run');
    assert.strictEqual(tokenCalls, tokensBeforeKeyed + 1);
    assert.strictEqual(calls.length, 3, 'one auth retry and one repeated delivery use the same request');
    assert.notStrictEqual(calls[0].jti, calls[1].jti);
    assert.ok(calls.every((c) => c.tokenOk && c.method === 'POST'));
    for (const call of calls) {
        assert.strictEqual(call.body.idempotency_key, stableKey);
        assert.deepStrictEqual(call.body, calls[0].body, 'rotation does not alter the body or owner');
        assert.deepStrictEqual(call.body.attribution, { service: 'live', type: 'user', id: '42' });
        assert.ok(!Object.hasOwn(call.body, 'on_behalf_of'));
        assert.ok(!Object.hasOwn(call.body, 'credential'));
        assert.strictEqual(call.body.input.max_tokens, 96);
    }
    const invalidKeys = [null, '', 'tooTiny', 'unscoped title request', 'x'.repeat(129)];
    for (const idempotencyKey of invalidKeys) assert.strictEqual(await svc.complete({ ...opts, idempotencyKey }), null);
    assert.strictEqual(calls.length, 3, 'invalid explicit keys cannot silently become unkeyed spend');
    assert.strictEqual(tokenCalls, tokensBeforeKeyed + 1, 'invalid keys also do not touch OAuth');

    // 5b. A stop/Kill while service headers resolve (or before a 401 retry) never dispatches the billable run POST.
    {
        const principal = require('../server/net/network-principal');
        const origHeaders = principal.serviceHeaders;
        let guardAlive = true;
        principal.serviceHeaders = async (...args) => { const headers = await origHeaders(...args); guardAlive = false; return headers; };
        calls.length = 0;
        const stoppedBeforePost = await svc.run('live.translate', { text: 'stopped during headers' }, { guard: async () => guardAlive });
        assert.strictEqual(stoppedBeforePost, null, 'a stop during serviceHeaders resolves no run');
        assert.strictEqual(calls.length, 0, 'the initial run POST is never sent after the stop');

        guardAlive = true;
        let headerCalls = 0;
        principal.serviceHeaders = async (...args) => {
            const headers = await origHeaders(...args);
            headerCalls++;
            if (headerCalls >= 2) guardAlive = false;
            return headers;
        };
        calls.length = 0;
        script.next.push({ status: 401, body: { code: 'token.expired' } });
        const stoppedBeforeRetry = await svc.run('live.translate', { text: 'stopped before retry' }, { guard: async () => guardAlive });
        assert.strictEqual(stoppedBeforeRetry, null, 'a stop before the 401 retry resolves no run');
        assert.strictEqual(calls.length, 1, 'only the initial POST was sent; the 401 retry POST is suppressed');
        principal.serviceHeaders = origHeaders;
    }

    // 5c. The two actual director callers (normal plan and the fast reply) carry the stop guard through budget
    // preflight and service-header resolution, and suppress the 401 retry POST too.
    {
        const principal = require('../server/net/network-principal');
        const director = require('../server/ai/viewers/director');
        const llm = require('../server/ai/llm');
        const origHeaders = principal.serviceHeaders, origIsEnabled = llm.isEnabled, origWithin = llm.withinBudget;
        const own = { credentialSubject: 'usr_test_7' };
        for (const name of ['director.plan', 'director.quickReply']) {
            const call = (provider = own) => (name === 'director.plan'
                ? director.plan({ stableText: 'stable', volatileText: 'volatile', provider, ownerUserId: 7, guard: async () => guardAlive })
                : director.quickReply({ stableText: 'stable', situationText: '', bot: { username: 'bot' }, streamerLine: 'hello', provider, ownerUserId: 7, guard: async () => guardAlive }));
            let guardAlive = true;
            principal.serviceHeaders = async (...args) => { const headers = await origHeaders(...args); guardAlive = false; return headers; };
            calls.length = 0;
            assert.strictEqual(await call(), null, `${name}: a stop during service headers resolves no run`);
            assert.strictEqual(calls.length, 0, `${name}: the provider POST is never sent after the stop`);

            guardAlive = true;
            let headerCalls = 0;
            principal.serviceHeaders = async (...args) => {
                const headers = await origHeaders(...args);
                headerCalls++;
                if (headerCalls >= 2) guardAlive = false;
                return headers;
            };
            calls.length = 0;
            script.next.push({ status: 401, body: { code: 'token.expired' } });
            assert.strictEqual(await call(), null, `${name}: a stop before the retry resolves no run`);
            assert.strictEqual(calls.length, 1, `${name}: only the initial POST was sent; the 401 retry POST is suppressed`);

            // Site AI (provider null): a stop during the budget preflight never reaches the headers or the provider.
            guardAlive = true;
            principal.serviceHeaders = origHeaders;
            llm.isEnabled = async () => { guardAlive = false; return true; };
            llm.withinBudget = async () => true;
            calls.length = 0;
            assert.strictEqual(await call(null), null, `${name}: a stop during the AI enabled check resolves no run`);
            assert.strictEqual(calls.length, 0, `${name}: no provider POST after a stop in the budget preflight`);

            guardAlive = true;
            llm.isEnabled = async () => true;
            llm.withinBudget = async () => { guardAlive = false; return true; };
            calls.length = 0;
            assert.strictEqual(await call(null), null, `${name}: a stop during the AI budget check resolves no run`);
            assert.strictEqual(calls.length, 0, `${name}: no provider POST after a stop in the budget check`);
        }
        principal.serviceHeaders = origHeaders;
        llm.isEnabled = origIsEnabled;
        llm.withinBudget = origWithin;
    }

    // 6. Images: OpenVibe.Media URLs are passed as URLs; anything else is downscaled here and sent inline.
    assert.deepStrictEqual(await svc.imageInput('https://openvibe.media/t/9', {}), { url: 'https://openvibe.media/t/9', max_width: 1024 });
    const inline = await svc.imageInput('/tmp/frame.jpg', { toVisionJpeg: async () => 'data:image/jpeg;base64,AAAA', maxWidth: 768 });
    assert.deepStrictEqual(inline, { data_url: 'data:image/jpeg;base64,AAAA', max_width: 768 });
    assert.strictEqual(await svc.imageInput('https://evil.example/x.png', { toVisionJpeg: async () => null }), null, 'other URLs are not forwarded');

    // 7. AI-ROUTE-02: explain keeps AI's own status, code and words when there is no run to give, whatever they say,
    //    and says when the work may still be running under its key (the Rundown picture job asks it again, uncounted).
    script.next.push({ status: 429, headers: { 'Retry-After': '30' }, body: { code: 'quota.exceeded', detail: 'quota exceeded' } });
    let ex = await svc.run('ai.image', { prompt: 'p' }, { idempotencyKey: 'k-explain-1', explain: true });
    assert.deepStrictEqual([ex.status, ex.phase, ex.in_flight, ex.error.status, ex.error.code, ex.error.retry_after_seconds], ['unanswered', 'create', false, 429, 'quota.exceeded', 30]);
    script.next.push({ status: 403, body: { code: 'policy.floor_refused', detail: '{"rule":"minors"}' } });
    ex = await svc.run('ai.image', { prompt: 'p' }, { idempotencyKey: 'k-explain-2', explain: true });
    assert.deepStrictEqual([ex.error.status, ex.error.code, ex.error.detail], [403, 'policy.floor_refused', '{"rule":"minors"}'], 'a typed refusal keeps its status and code');
    // The run was made and its poll failed: the same work, still running, under its id.
    script.next.push({ status: 202, body: { run: run({ status: 'running', output: null }) } });
    script.next.push({ status: 500, body: { code: 'internal', detail: 'poll broke' } });
    ex = await svc.run('ai.image', { prompt: 'p' }, { idempotencyKey: 'k-explain-3', waitMs: 5000, explain: true });
    assert.deepStrictEqual([ex.id, ex.status, ex.phase, ex.in_flight, ex.error.status, ex.error.code], [run().id, 'unanswered', 'poll', true, 500, 'internal']);
    // Nothing reached AI: no answer, nothing in flight.
    const savedUrl = process.env.OV_AI_INTERNAL_URL;
    process.env.OV_AI_INTERNAL_URL = 'http://127.0.0.1:1';
    ex = await svc.run('ai.image', { prompt: 'p' }, { idempotencyKey: 'k-explain-4', explain: true });
    assert.deepStrictEqual([ex.status, ex.in_flight, ex.error.status, ex.error.code], ['unanswered', false, 0, 'ai.unreachable']);
    // Without explain nothing changes for the other callers: still null.
    assert.strictEqual(await svc.run('ai.image', { prompt: 'p' }), null);
    process.env.OV_AI_INTERNAL_URL = savedUrl;
    // Review C1: an answer that does not say what happened leaves the work possibly made under its key: in flight.
    // A gateway's 5xx without AI's own code:
    script.next.push({ status: 502, body: null });
    ex = await svc.run('ai.image', { prompt: 'p' }, { idempotencyKey: 'k-explain-5', explain: true });
    assert.deepStrictEqual([ex.status, ex.phase, ex.in_flight, ex.error.status], ['unanswered', 'create', true, 502], 'a gateway 5xx is not an answer');
    // AI's own 5xx code is an answer: the run ended as it says.
    script.next.push({ status: 503, body: { code: 'ai.resting', detail: 'resting' } });
    ex = await svc.run('ai.image', { prompt: 'p' }, { idempotencyKey: 'k-explain-6', explain: true });
    assert.deepStrictEqual([ex.in_flight, ex.error.code], [false, 'ai.resting']);
    // A 2xx without a run in it:
    script.next.push({ status: 200, body: { nothing: true } });
    ex = await svc.run('ai.image', { prompt: 'p' }, { idempotencyKey: 'k-explain-7', explain: true });
    assert.deepStrictEqual([ex.in_flight, ex.error.code], [true, 'run.missing'], 'an answer without its run may still have made it');
    // AI's quota answer keeps its Retry-After from the body too.
    script.next.push({ status: 429, body: { code: 'quota.exceeded', detail: 'quota exceeded', retry_after_seconds: 3600 } });
    ex = await svc.run('ai.image', { prompt: 'p' }, { idempotencyKey: 'k-explain-8', explain: true });
    assert.deepStrictEqual([ex.in_flight, ex.error.code, ex.error.retry_after_seconds], [false, 'quota.exceeded', 3600]);
    // One request keeps both records (the merge with main's runOutcome): the per-call outcome the AI viewers' refusal
    // wait reads, and explain's own failure, each with its own shape. Only a positive Retry-After is a hint (main's rule).
    script.next.push({ status: 429, headers: { 'Retry-After': '45' }, body: { code: 'quota.exceeded', detail: 'quota exceeded' } });
    let both = await svc.runOutcome('ai.image', { prompt: 'p' }, { idempotencyKey: 'k-explain-9', explain: true });
    assert.deepStrictEqual(both.problem, { status: 429, code: 'quota.exceeded', retry_after_seconds: 45 }, 'runOutcome still gets its problem');
    assert.deepStrictEqual([both.cancelled, both.run.status, both.run.in_flight, both.run.error.code, both.run.error.retry_after_seconds], [false, 'unanswered', false, 'quota.exceeded', 45]);
    script.next.push({ status: 503, headers: { 'Retry-After': '-5' }, body: { code: 'ai.resting', detail: 'resting' } });
    both = await svc.runOutcome('ai.image', { prompt: 'p' }, { idempotencyKey: 'k-explain-10', explain: true });
    assert.deepStrictEqual([both.problem.code, both.problem.retry_after_seconds, both.run.error.code, both.run.error.retry_after_seconds], ['ai.resting', null, 'ai.resting', null], 'a negative Retry-After is no hint for either');
    // explain next to prepareInput (the AI viewers' dispatch-time input, merged with AI-ROUTE-02): a withdrawn input
    // sends nothing, is cancelled for runOutcome and says so for explain, never an uncertain run.missing in flight.
    {
        const before = calls.length;
        let prepared = 0;
        const withdrawn = await svc.runOutcome('ai.image', { prompt: 'p' }, { idempotencyKey: 'k-explain-11', explain: true, prepareInput: async () => { prepared++; return null; } });
        assert.strictEqual(calls.length, before, 'a withdrawn input sends no request');
        assert.deepStrictEqual([prepared, withdrawn.cancelled, withdrawn.problem], [1, true, null], 'a withdrawn input is cancelled, not a refusal');
        assert.deepStrictEqual([withdrawn.run.status, withdrawn.run.in_flight, withdrawn.run.error.code, withdrawn.run.error.sent, withdrawn.run.error.uncertain], ['unanswered', false, 'ai.stopped', false, false], 'explain says nothing was sent');
        // The input is built fresh on the 401 retry, and an answer's failure still fills both records.
        script.next.push({ status: 401, body: { code: 'auth.invalid' } });
        script.next.push({ status: 429, headers: { 'Retry-After': '20' }, body: { code: 'quota.exceeded', detail: 'quota exceeded' } });
        const retried = await svc.runOutcome('ai.image', { prompt: 'p' }, { idempotencyKey: 'k-explain-12', explain: true, prepareInput: async () => ({ prompt: `fresh-${++prepared}` }) });
        assert.deepStrictEqual(calls.slice(before).map((c) => c.body.input.prompt), ['fresh-2', 'fresh-3'], 'each send carries the input built right before it');
        assert.deepStrictEqual(retried.problem, { status: 429, code: 'quota.exceeded', retry_after_seconds: 20 });
        assert.deepStrictEqual([retried.cancelled, retried.run.error.code, retried.run.error.retry_after_seconds], [false, 'quota.exceeded', 20]);
    }
    // prepareInput next to the AI viewers' dispatch hooks (the highlight PR): a withdrawn input never left, so the caller
    // hears onUnsent (its intents stay for a later pass, nothing can bill twice), never onDispatch; one that throws
    // says the same and its error still reaches the caller. After a 401, a withdrawn retry is the 401's refusal.
    {
        const before = calls.length;
        const seen = [];
        const hooks = { onDispatch: () => seen.push('dispatch'), onUnsent: () => seen.push('unsent'), onAdmissionRefused: (st) => seen.push(`refused ${st}`) };
        const withdrawn = await svc.runOutcome('ai.image', { prompt: 'p' }, { idempotencyKey: 'k-hooks-1', ...hooks, prepareInput: async () => null });
        assert.deepStrictEqual([withdrawn.cancelled, seen, calls.length - before], [true, ['unsent'], 0], 'a withdrawn input is unsent, never dispatched');
        seen.length = 0;
        await assert.rejects(svc.runOutcome('ai.image', { prompt: 'p' }, { idempotencyKey: 'k-hooks-2', ...hooks, prepareInput: async () => { throw new Error('prep broke'); } }), /prep broke/);
        assert.deepStrictEqual([seen, calls.length - before], [['unsent'], 0], 'a throwing prepareInput sends nothing and says so');
        seen.length = 0;
        let built = 0;
        script.next.push({ status: 401, body: { code: 'auth.invalid' } });
        const retryWithdrawn = await svc.runOutcome('ai.image', { prompt: 'p' }, { idempotencyKey: 'k-hooks-3', ...hooks, prepareInput: async () => (++built === 1 ? { prompt: 'first' } : null) });
        assert.deepStrictEqual([retryWithdrawn.cancelled, seen, calls.length - before], [true, ['dispatch', 'refused 401'], 1], 'the first POST left; the withdrawn retry is the 401 refusal');
    }
    // Which failed requests may have reached AI: only a connection never made sent nothing.
    const cause = (code) => Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error(code), { code }) });
    assert.strictEqual(svc.mayHaveSent(cause('ECONNREFUSED')), false);
    assert.strictEqual(svc.mayHaveSent(cause('ENOTFOUND')), false);
    assert.strictEqual(svc.mayHaveSent(cause('ECONNRESET')), true, 'a reset may come after the request went out');
    assert.strictEqual(svc.mayHaveSent(cause('UND_ERR_SOCKET')), true);
    assert.strictEqual(svc.mayHaveSent(new TypeError('fetch failed')), true, 'no cause is not proof nothing went out');
    // A cost is what AI reported, never a missing number read as 0.
    assert.deepStrictEqual([svc.reportedCost(0), svc.reportedCost('0.04'), svc.reportedCost(null), svc.reportedCost(undefined), svc.reportedCost('x'), svc.reportedCost(-1)], [0, 0.04, null, null, null, null]);
    {
        // The image route: a request that timed out, and AI's answer for a run still running after its wait, are in flight.
        const principal = require('../server/net/network-principal');
        const origHeaders = principal.serviceHeaders;
        const origFetch = global.fetch;
        principal.serviceHeaders = async () => ({ Authorization: 'Bearer test' });
        try {
            global.fetch = async () => { throw new DOMException('The operation was aborted due to timeout', 'TimeoutError'); };
            let im = await svc.image({ prompt: 'p', idempotencyKey: 'k-img-1' });
            assert.deepStrictEqual([im.ok, im.status, im.code, im.in_flight], [false, 0, 'ai.timeout', true], 'a timed-out ask may still be running');
            global.fetch = async () => { throw cause('ECONNREFUSED'); };
            im = await svc.image({ prompt: 'p', idempotencyKey: 'k-img-2' });
            assert.deepStrictEqual([im.code, im.in_flight], ['ai.unreachable', false], 'a connection never made sent nothing');
            // Review C1: a connection that broke after it was made may have sent the ask: in flight, the key kept.
            global.fetch = async () => { throw cause('ECONNRESET'); };
            im = await svc.image({ prompt: 'p', idempotencyKey: 'k-img-2b' });
            assert.deepStrictEqual([im.code, im.in_flight], ['ai.connection_lost', true]);
            global.fetch = async () => { throw new TypeError('fetch failed'); };
            im = await svc.image({ prompt: 'p', idempotencyKey: 'k-img-2c' });
            assert.deepStrictEqual([im.code, im.in_flight], ['ai.connection_lost', true], 'unknown is never read as nothing sent');
            // #1612 merged with AI-ROUTE-02: a held run's payer (onSettled) reads "sent" by the same rule. A connection
            // never made cost nothing (its hold is given back); a broken one, a timeout or no cause keeps the hold.
            const settledBy = async (fail) => {
                global.fetch = async () => { throw fail(); };
                let got = null;
                const r = await svc.structured('live.viewers.plan', { x: 1 }, { idempotencyKey: `k-held-${Math.random()}`, maxCostUsd: 0.01, onSettled: (_r, s) => { got = s; } });
                assert.strictEqual(r, null);
                return got;
            };
            assert.deepStrictEqual(await settledBy(() => cause('ECONNREFUSED')), { known: true, cost: 0 }, 'a connection never made was never billed');
            assert.deepStrictEqual(await settledBy(() => cause('ENOTFOUND')), { known: true, cost: 0 });
            assert.deepStrictEqual(await settledBy(() => cause('ECONNRESET')), { known: false }, 'a reset may have reached AI: the cost is unknown');
            assert.deepStrictEqual(await settledBy(() => new TypeError('fetch failed')), { known: false }, 'no cause is not proof nothing went out');
            assert.deepStrictEqual(await settledBy(() => new DOMException('The operation was aborted due to timeout', 'TimeoutError')), { known: false });
            global.fetch = origFetch;
            // A gateway's 5xx (no AI code) and a 2xx that cannot be read are in flight too: the same key gets the run back.
            script.next.push({ status: 502, body: null });
            im = await svc.image({ prompt: 'p', idempotencyKey: 'k-img-2d' });
            assert.deepStrictEqual([im.status, im.in_flight], [502, true]);
            script.next.push({ status: 200, body: { id: 'x' } });
            im = await svc.image({ prompt: 'p', idempotencyKey: 'k-img-2e' });
            assert.deepStrictEqual([im.ok, im.status, im.in_flight], [false, 200, true], 'a 2xx without its images was made, and may be paid');
            // Review C2: a picture whose answer reports no cost says so; a reported 0 is a measured 0.
            script.next.push({ status: 200, body: { id: 'img_1', data: [{ b64_json: 'AAAA' }], x_openvibe: { run_id: 'run_img_1' } } });
            im = await svc.image({ prompt: 'p', idempotencyKey: 'k-img-2f' });
            assert.deepStrictEqual([im.ok, im.cost_usd, im.cost_measured, im.run_id], [true, 0, false, 'run_img_1'], 'no cost reported is not a free picture');
            script.next.push({ status: 200, body: { id: 'img_2', data: [{ b64_json: 'AAAA' }], x_openvibe: { run_id: 'run_img_2', cost_usd: 0 } } });
            im = await svc.image({ prompt: 'p', idempotencyKey: 'k-img-2g' });
            assert.deepStrictEqual([im.cost_usd, im.cost_measured], [0, true]);
            script.next.push({ status: 200, body: { id: 'img_3', data: [{}], x_openvibe: { run_id: 'run_img_3', cost_usd: 0.03 } } });
            im = await svc.image({ prompt: 'p', idempotencyKey: 'k-img-2h' });
            assert.deepStrictEqual([im.ok, im.code, im.cost_usd, im.cost_measured, im.ran], [false, 'output.invalid', 0.03, true, true], 'a run with no picture keeps what it cost');
            script.next.push({ status: 503, body: { error: { message: 'Image provider unavailable', code: 'run.failed' } } });
            im = await svc.image({ prompt: 'p', idempotencyKey: 'k-img-3' });
            assert.deepStrictEqual([im.status, im.code, im.in_flight], [503, 'run.failed', true]);
            script.next.push({ status: 503, body: { error: { message: 'Your request was rejected by the safety system.', code: 'provider.http' } } });
            im = await svc.image({ prompt: 'p', idempotencyKey: 'k-img-4' });
            assert.deepStrictEqual([im.status, im.code, im.in_flight], [503, 'provider.http', false], 'an ended run keeps its status and code');
        } finally {
            global.fetch = origFetch;
            principal.serviceHeaders = origHeaders;
        }
    }

    network.close();
    ai.close();
    console.log('ai service client: all checks passed');
    process.exit(0);
})().catch((err) => { console.error(err); process.exit(1); });
