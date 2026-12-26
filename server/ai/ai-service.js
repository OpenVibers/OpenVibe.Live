/**
 * ai-service.js — Live as a CONSUMER of OpenVibe.AI (roadmap Wave 13; the only mode since WS-O task 2).
 *
 * Live calls no model provider itself and keeps no shared provider key: every AI call is a workflow
 * run on OpenVibe.AI (ai.openvibe.network, internal OV_AI_INTERNAL_URL), authenticated with Live's
 * Network service token for audience openvibe.ai (network-principal). AI_SERVICE=off turns all of it
 * off (every call answers null); any other value, or none, is on. The old AI_SERVICE=remote still
 * means on.
 *
 *   structured(workflow, input, opts) -> the run's output object, or null
 *        for workflows whose prompt lives in OpenVibe.AI (live.translate, live.paste.*,
 *        live.stream.*, live.streamer.overview, live.media.overview, live.stream.recap)
 *   complete(o, { toVisionJpeg }) -> the llm.complete() result shape, or null
 *        for every other llm.complete() call: the prompt Live rendered is sent as a passthrough run of
 *        the workflow that owns that feature (KIND_TO_WORKFLOW), so each run is still attributable
 *        to one workflow + model + run
 *
 * null means "no AI answer" (AI off, over budget, provider down): quota refusals (429), failed runs,
 * an unreachable service, and SYNTHETIC answers (the AI service's stub provider) all come back as
 * null — synthetic text never reaches a Live page. A streamer's own key stored in OpenVibe.AI
 * (byo-credentials.js) runs here too, as complete({ credentialSubject }): the run carries
 * credential { subject }.
 */
'use strict';
const principal = require('../net/network-principal');

const AUDIENCE = 'openvibe.ai';
const TERMINAL = new Set(['succeeded', 'cached', 'failed', 'cancelled']);

/** llm.complete() kind -> the OpenVibe.AI workflow that owns that feature (same table as the service). */
const KIND_TO_WORKFLOW = {
    ai_viewers_director: 'live.viewers.plan', ai_viewers_reply: 'live.viewers.reply', ai_viewers: 'live.viewers.line', ai_viewers_fold: 'live.viewers.fold',
    chat_global: 'live.chat.insight', chat_user: 'live.chat.insight', chat_relay: 'live.chat.insight', chat_anon: 'live.chat.insight', combined_overview: 'live.chat.insight', session_titles: 'live.chat.insight',
    moment_vod_rank: 'live.moments.rank', moment_pick: 'live.moments.pick', auto_clip_confirm: 'live.clips.confirm', hero_slogans: 'live.hero.slogans', home_star: 'live.home.star',
    status_check: 'live.status_check',
};
const ROLES = ['chat', 'vision', 'director', 'summary', 'legacy'];

function enabled() { return String(process.env.AI_SERVICE || '').trim().toLowerCase() !== 'off'; }
function baseUrl() { return String(process.env.OV_AI_INTERNAL_URL || 'http://127.0.0.1:4700').replace(/\/+$/, ''); }
function workflowFor(kind) { return KIND_TO_WORKFLOW[kind] || 'live.complete'; }

let _lastWarn = 0;
function warn(msg) {
    if (Date.now() - _lastWarn < 60_000) return;
    _lastWarn = Date.now();
    console.warn(`[AI service] ${msg}`);
}

/**
 * The last problem AI answered with, for the caller that shows it to a person: today only `ai.resting` (503:
 * every provider is out of balance, paused or busy). A product asks this instead of inventing an error, and
 * shows the human sentence AI sent. Cleared when a run succeeds.
 */
let _lastProblem = null;
function lastProblem() { return _lastProblem; }
const RESTING = { code: 'ai.resting', detail: 'AI is resting for a moment' };

/**
 * Did a request that failed reach AI? (AI-ROUTE-02.) Only a failure before any connection was made (refused, no such
 * host, unreachable network) sent nothing. Anything else (a timeout, a reset or a hang-up, an error with no cause) may
 * have reached AI, so the work may be running, and may be paid, under its idempotency key: the caller keeps the key
 * and asks again with it. Unknown is never read as "nothing was sent".
 */
const NOT_SENT = new Set(['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'ENETUNREACH', 'EHOSTUNREACH', 'UND_ERR_CONNECT_TIMEOUT', 'ERR_INVALID_URL']);
function mayHaveSent(e) {
    const c = e && e.cause;
    const code = (e && e.code) || (c && (c.code || (Array.isArray(c.errors) && c.errors[0] && c.errors[0].code))) || '';
    // fetch refuses a blocked port itself, before any connection ("bad port", no code).
    if (c && !code && c.message === 'bad port') return false;
    return !NOT_SENT.has(String(code));
}
/** A cost AI reported, or null when it reported none (null, missing or not a number is not a measured 0). */
function reportedCost(v) {
    if (v === null || v === undefined || v === '' || typeof v === 'boolean') return null;
    const n = Number(v);
    return Number.isFinite(n) && n >= 0 ? n : null;
}

/**
 * hooks (optional, per call):
 *   outcome: filled with what happened to THIS request, so a caller never has to read the module-wide lastProblem()
 *   that any other run (another stream, another feature) may have overwritten meanwhile:
 *     { cancelled: true }                                      the guard stopped it; nothing was sent
 *     { problem: { status, code, retry_after_seconds } }       AI refused or could not be reached
 *   track (a run's POST only): { sent, status } — whether the request may have reached AI, and the HTTP status it got
 *   back, so a payer can tell a run that cannot have been billed (never sent, or refused with a 4xx) from one whose
 *   cost is unknown. A failed request counts as sent unless no connection was ever made (mayHaveSent, AI-ROUTE-02).
 *   why (AI-ROUTE-02): keeps the status and AI's own code and words when the answer is null, whatever they say, and
 *   whether the request reached AI: { status, code, detail, retry_after_seconds, sent, uncertain }.
 *   `uncertain`: the request reached AI (or may have) and its outcome is not known: no answer came back, a gateway
 *   answered 5xx without AI's own code, or a 2xx answer could not be read.
 *   onDispatch / onUnsent / onAdmissionRefused(status): whether a request left, never left, or was refused admission
 *   (401/402/403/429 on a POST: no model work admitted), for a caller deciding whether a retry could bill twice.
 *   prepareInput: builds the run's input right before the POST (and again before a 401 retry); null withdraws it.
 */
function _retryAfterSeconds(res) { const n = Number(res && res.headers && res.headers.get('retry-after')); return n > 0 ? n : null; }   // a huge one is kept (the caller caps it)
async function _fetchJson(method, path, body, timeoutMs, retried = false, guard = null, hooks = null) {
    const runNotFound = !!hooks?.runNotFound;
    const outcome = hooks?.outcome || null;
    const why = hooks?.why || null;
    const track = hooks?.track || null;
    const prepareInput = hooks?.prepareInput || null;
    const note = (o) => { if (outcome) Object.assign(outcome, o); };
    const explain = (o) => { if (why) Object.assign(why, { status: 0, code: '', detail: '', retry_after_seconds: null, sent: false, uncertain: false }, o); };
    const stopped = () => { note({ cancelled: true }); explain({ code: 'ai.stopped', detail: 'stopped before the request was sent' }); };
    const refused = (status) => { try { hooks?.onAdmissionRefused?.(status); } catch { /* */ } };
    const unsent = () => {
        // A 401 first attempt didn't admit work either, even if its one retry can't be sent.
        if (retried) refused(401);
        else { try { hooks?.onUnsent?.(); } catch { /* */ } }
    };
    const dispatched = () => { try { hooks?.onDispatch?.(); } catch { /* */ } };
    let headers;
    try { headers = await principal.serviceHeaders(AUDIENCE); } catch (e) {
        warn(`no service token for ${AUDIENCE}: ${e.message}`);
        note({ problem: { status: 0, code: 'ai.no_token', retry_after_seconds: null } });
        explain({ code: 'ai.no_token', detail: e.message });
        unsent();
        return null;
    }
    // Final admission after token resolution: a stop/Kill while service headers were resolving must not send the
    // billable run POST (nor its 401 retry).
    try { if (guard && !await guard()) { stopped(); unsent(); return null; } }
    catch { stopped(); unsent(); return null; }
    // A caller with time-sensitive input constructs it only after every dispatch prerequisite.
    // Rebuild even on the authenticated retry; a stale protected snapshot must never be reused.
    // No input (null) means the caller withdrew the run: nothing was sent, so it is cancelled, not refused.
    if (prepareInput) {
        let input;
        try { input = await prepareInput(); } catch (e) { unsent(); throw e; }
        if (input == null) { note({ cancelled: true }); explain({ code: 'ai.stopped', detail: 'withdrawn before the request was sent' }); unsent(); return null; }
        body = { ...body, input };
    }
    let res;
    dispatched();
    if (track) { track.sent = true; track.status = null; }
    try {
        res = await fetch(`${baseUrl()}${path}`, {
            method,
            headers: { ...headers, Accept: 'application/json', ...(body ? { 'Content-Type': 'application/json' } : {}) },
            body: body ? JSON.stringify(body) : undefined,
            signal: AbortSignal.timeout(timeoutMs),
        });
    } catch (e) {
        warn(`${method} ${path} failed: ${e.message}`);
        note({ problem: { status: 0, code: 'ai.unreachable', retry_after_seconds: null } });
        // A timeout or a broken connection: the request may have gone out and nobody knows how it ended. Only a
        // connection that was never made sent nothing (mayHaveSent).
        const timedOut = !!e && (e.name === 'TimeoutError' || e.name === 'AbortError');
        const sent = timedOut || mayHaveSent(e);
        if (track) track.sent = sent;
        explain({ code: timedOut ? 'ai.timeout' : sent ? 'ai.connection_lost' : 'ai.unreachable', detail: String(e && e.message || e).slice(0, 300), sent, uncertain: sent });
        return null;
    }
    if (track) track.status = res.status;
    const json = await res.json().catch(() => null);
    if (res.status === 401 && !retried) {                     // stale/rotated token: fetch a new one once
        try { if (guard && !await guard()) { stopped(); refused(401); return null; } }
        catch { stopped(); refused(401); return null; }
        principal.invalidate(AUDIENCE);
        return await _fetchJson(method, path, body, timeoutMs, true, guard, hooks);
    }
    // AI's own answer that it has no such run (run.not_found), for a caller that keeps run ids: not an outage.
    if (runNotFound && res.status === 404 && json && json.code === 'run.not_found') return { runNotFound: true };
    // A terminal run POST denied by authentication/permission/quota did not admit model work.
    // Neither a recovered 401 nor an HTTP admission refusal is a content policy-floor result.
    if (method === 'POST' && [401, 402, 403, 429].includes(res.status)) refused(res.status);
    const answered = () => explain({
        status: res.status, sent: true,
        code: String((json && json.code) || (res.status === 429 ? 'quota.exceeded' : `http.${res.status}`)).slice(0, 80),
        detail: String((json && (json.detail || json.message)) || `HTTP ${res.status}`).slice(0, 400),
        retry_after_seconds: _retryAfterSeconds(res) || Number(json && json.retry_after_seconds) || null,
        // A 5xx without AI's own code came from a gateway in front of it: the run may exist.
        uncertain: res.status >= 500 && !(json && json.code),
    });
    if (res.status === 429) {
        warn(`quota: ${(json && json.detail) || 'refused'} (retry after ${res.headers.get('retry-after') || '?'}s)`);
        note({ problem: { status: 429, code: (json && json.code) || 'quota.exceeded', retry_after_seconds: _retryAfterSeconds(res) } });
        answered();
        return null;
    }
    if (!res.ok && res.status !== 202) {
        // AI is resting (ai.resting): keep its sentence so a product can show it instead of "could not answer".
        if (res.status === 503 && json && json.code === 'ai.resting') _lastProblem = { ...RESTING, retry_after_seconds: Number(res.headers.get('retry-after')) || null };
        // The code and AI's own detail (it names the workflow a 403 refused, 11-15: nine namespace_denied a day, unnamed).
        warn(`${method} ${path} returned ${res.status} ${(json && json.code) || ''}${json && json.detail ? `: ${String(json.detail).slice(0, 160)}` : ''}`);
        note({ problem: { status: res.status, code: (json && json.code) || `http.${res.status}`, retry_after_seconds: _retryAfterSeconds(res) } });
        answered();
        return null;
    }
    // A 2xx whose body could not be read: AI took the request, and what it made is not known.
    if (json === null) explain({ status: res.status, sent: true, code: 'ai.unreadable', detail: `HTTP ${res.status} with a body that is not JSON`, uncertain: true });
    return json;
}

/**
 * Run a workflow and wait for it. Returns the run object (any terminal status) or null.
 * opts: { target, attribution, idempotencyKey, maxCostUsd, waitMs (default 60s), timeoutMs, options, explain }
 * maxCostUsd: the most the run may cost (its max_cost_usd, a plain decimal in whole nano-USD, rounded down), for a
 * payer that holds a ceiling per run (viewers/budget.js reserveLook).
 * options are the run's own options, e.g. { latency: 'batch', deadline_hours } (with waitMs 0 the queued run comes
 * back at once; the caller keeps its id and collects the answer later with getRun).
 *
 * `explain: true` (AI-ROUTE-02) never answers null for an AI that is on: a run that could not be created or read is
 * { id, status: 'unanswered', phase: 'create'|'poll', in_flight, error: { status, code, detail, retry_after_seconds } }
 * with AI's own status and code. in_flight is true whenever the work may exist under the idempotency key and its end
 * is not known: the run exists and its poll failed, the create timed out or its connection broke, a gateway answered
 * 5xx without AI's own code, or AI answered without a run. The caller asks again with the same key (one run per key).
 * Only an answer that says what happened (AI's own code, a 4xx) or a connection never made is not in flight. A run
 * still queued or running at the deadline comes back as it is, as before.
 */
function _plainUsd(v) {
    const n = Number(v);
    if (v == null || !Number.isFinite(n) || n < 0) return undefined;
    return (Math.floor(n * 1e9 + 1e-6) / 1e9).toFixed(9);
}
async function run(workflow, input, opts = {}) { return await _run(workflow, input, opts, null); }

/**
 * run(), plus what happened to this one run: { run, cancelled, problem }. `problem` ({ status, code,
 * retry_after_seconds }) is set when AI refused the request (429, 503, …) or could not be reached; `cancelled` when the
 * guard stopped it before anything was sent. Unlike lastProblem() it belongs to this call alone.
 */
async function runOutcome(workflow, input, opts = {}) {
    const outcome = { cancelled: false, problem: null };
    const r = await _run(workflow, input, opts, outcome);
    return { run: r, cancelled: !!outcome.cancelled, problem: outcome.problem || null };
}

async function _run(workflow, input, { target, attribution, idempotencyKey, maxCostUsd = null, waitMs = 60000, pollMs = 0, credentialSubject = null, task = null, guard = null, options = null, explain = false, track = null, onDispatch = null, onUnsent = null, onAdmissionRefused = null, prepareInput = null } = {}, outcome = null) {
    if (!enabled()) { if (outcome) outcome.cancelled = true; try { onUnsent?.(); } catch { /* */ } return null; }
    _lastProblem = null;
    const wait = Math.max(0, Math.min(60000, waitMs));
    const why = explain ? {} : null;
    const created = await _fetchJson('POST', `/api/v1/runs?wait=${wait}`, {
        workflow, input, target: target || undefined, attribution: attribution || undefined, idempotency_key: idempotencyKey || undefined,
        max_cost_usd: _plainUsd(maxCostUsd),
        // The AI task the run is for (12-13): its model order, preference, size and budgets on Exchange's Images page apply.
        task: task || undefined,
        credential: credentialSubject ? { subject: credentialSubject } : undefined,
        options: options || undefined,
    }, wait + 15000, false, guard, { outcome, why, track, onDispatch, onUnsent, onAdmissionRefused, prepareInput });
    let r = created && created.run;
    if (!r) {
        if (outcome && !outcome.cancelled && !outcome.problem) outcome.problem = { status: 0, code: 'run.missing', retry_after_seconds: null };
        if (!explain) return null;
        const error = why && why.code ? why : { status: 502, code: 'run.missing', detail: 'AI answered without a run', retry_after_seconds: null, sent: true, uncertain: true };
        return { id: null, status: 'unanswered', phase: 'create', in_flight: !!(error.sent && (!error.status || error.uncertain)), error };
    }
    // Still queued/running after the wait: poll (the service caps a wait at 60 s; pollMs keeps polling longer,
    // for work like a transcript window that takes minutes).
    const deadline = Date.now() + Math.max(wait, Math.min(30 * 60000, Number(pollMs) || 0));
    while (!TERMINAL.has(r.status) && Date.now() < deadline) {
        await new Promise(res => setTimeout(res, 1000));
        const pollWhy = explain ? {} : null;
        const again = await _fetchJson('GET', `/api/v1/runs/${encodeURIComponent(r.id)}`, null, 15000, false, null, { outcome, why: pollWhy });
        if (!again || !again.run) {
            if (outcome && !outcome.problem) outcome.problem = { status: 0, code: 'run.lost', retry_after_seconds: null };
            if (!explain) return null;
            // The run exists and was not seen to end: it is still the caller's work, under the same key.
            return { id: r.id, status: 'unanswered', phase: 'poll', in_flight: true, last_status: r.status, error: pollWhy && pollWhy.code ? pollWhy : { status: 502, code: 'run.missing', detail: 'AI answered without the run', retry_after_seconds: null, sent: true } };
        }
        r = again.run;
    }
    if (r.error && r.error.code === 'ai.resting') _lastProblem = { ...RESTING, detail: r.error.detail || RESTING.detail };
    return r;
}

/**
 * One run by id as it is now (any status); { id, status: 'not_found' } when AI answers that it has no such run (it
 * will never answer); null when AI did not answer at all (unreachable, refused).
 */
async function getRun(runId) {
    if (!enabled() || !runId) return null;
    const json = await _fetchJson('GET', `/api/v1/runs/${encodeURIComponent(runId)}`, null, 15000, false, null, { runNotFound: true });
    if (json && json.runNotFound) return { id: String(runId), status: 'not_found' };
    return (json && json.run) || null;
}

/**
 * Cancel one of Live's own runs (POST /api/v1/runs/:id/cancel): a batch run not yet handed to a provider leaves its
 * queue and is never charged. → the run as it is now, { id, status: 'not_found' }, or null (already finished: AI
 * answers 409; or no answer at all).
 */
async function cancelRun(runId) {
    if (!enabled() || !runId) return null;
    const json = await _fetchJson('POST', `/api/v1/runs/${encodeURIComponent(runId)}/cancel`, null, 15000, false, null, { runNotFound: true });
    if (json && json.runNotFound) return { id: String(runId), status: 'not_found' };
    return (json && json.run) || null;
}

/**
 * POST one of AI's direct audio routes (M33: registering the source captions track).
 * Status-aware fire-and-log: { status, body } — status 0 when no request reached AI.
 * Callers classify transient vs permanent from the status (retry policy lives with them).
 */
async function postAudioRoute(path, body, timeoutMs = 30000) {
    if (!enabled()) return { status: 0, body: null };
    const onceAudio = async (retried = false) => {
        let headers;
        try { headers = await principal.serviceHeaders(AUDIENCE); } catch (e) { warn(`no service token for ${AUDIENCE}: ${e.message}`); return { status: 0, body: null }; }
        let res;
        try {
            res = await fetch(`${baseUrl()}${path}`, {
                method: 'POST',
                headers: { ...headers, Accept: 'application/json', 'Content-Type': 'application/json' },
                body: JSON.stringify(body),
                signal: AbortSignal.timeout(timeoutMs),
            });
        } catch (e) { warn(`${path} failed: ${e.message}`); return { status: 0, body: null }; }
        if (res.status === 401 && !retried) { principal.invalidate(AUDIENCE); return await onceAudio(true); }
        const json = await res.json().catch(() => null);
        if (!res.ok) warn(`${path} returned ${res.status} ${(json && json.code) || ''}${json && json.detail ? `: ${String(json.detail).slice(0, 160)}` : ''}`);
        return { status: res.status, body: json };
    };
    return await onceAudio();
}

/** A usable (real, finished) output or null. */
function usable(r) {
    if (!r || !['succeeded', 'cached'].includes(r.status)) return null;
    if (r.synthetic) { warn(`${r.workflow && r.workflow.key} answered from the stub provider; treating it as no answer`); return null; }
    return r.output || null;
}

// Live's ai_usage table keeps metering remote runs too (per-streamer budgets, admin cost views);
// llm.js installs the recorder so this module stays free of the database.
let _recorder = null;
function setRecorder(fn) { _recorder = typeof fn === 'function' ? fn : null; }
/**
 * Records the run (best-effort: never throws, never rejects); await it so the row is there before the caller goes on.
 * → true when a row was written. A succeeded, real run is recorded; with m.paidFailures (a payer under a Live cap: the
 * AI viewers' looks) a finished run that failed, was cancelled or answered from the stub is recorded too when it
 * still cost money (12-21: its known cost was dropped, so the caps never counted it). With m.held the row already
 * exists (the run's held ceiling) and its payer puts the known cost on it.
 */
async function meter(r, m) {
    // A run whose ceiling was held in ai_usage before it was sent (m.held, viewers/budget.js) is settled on that row by
    // its payer, never written twice.
    if (m && m.held === true && r) return true;
    if (!_recorder || !m || !r) return false;
    const real = r.status === 'succeeded' && !r.synthetic;
    if (!real && !(m.paidFailures === true && TERMINAL.has(r.status) && _costOf(r) > 0)) return false;
    try { await _recorder(r, m); return true; } catch { return false; /* metering is best-effort */ }
}
function _costOf(r) { const c = Number(r && r.usage && r.usage.cost_usd); return Number.isFinite(c) && c > 0 ? c : 0; }

/**
 * What a run is known to have cost, once structured() is done with it: { known: true, cost } when the run finished
 * (its cost is its usage, and any cost above zero is in ai_usage) or could not have been billed (never sent, or refused
 * with a 4xx before it ran); { known: false } when it was sent and Live never learned its end (no answer, a timeout, a
 * 5xx, still running when the wait ran out), or a cost could not be recorded.
 */
function _settleOf(r, track, recorded) {
    if (r && TERMINAL.has(r.status)) {
        const cost = _costOf(r);
        return cost > 0 && !recorded ? { known: false } : { known: true, cost };
    }
    if (!track.sent) return { known: true, cost: 0 };
    const st = Number(track.status);
    if (!r && st >= 400 && st < 500) return { known: true, cost: 0 };
    return { known: false };
}

/**
 * opts: run() options plus meter: { kind, role, ownerUserId, source, paidFailures } for Live's ai_usage row, and
 * onSettled(run, { known, cost }), told once the row is written what the run is known to have cost (a payer reconciles
 * its hold with it: viewers/budget.js reserveLook).
 */
async function structured(workflow, input, opts = {}) {
    const track = { sent: false, status: null };
    const r = await run(workflow, input, { ...opts, track, attribution: opts.attribution || ownerRef(opts.meter && opts.meter.ownerUserId) });
    const recorded = await meter(r, opts.meter);
    if (typeof opts.onSettled === 'function') { try { opts.onSettled(r, _settleOf(r, track, recorded)); } catch { /* the caller's bookkeeping */ } }
    // The hard floor refused the input: the same input is refused again, so the caller may remember it (onRefused).
    const rule = refusalRule(r);
    if (rule && typeof opts.onRefused === 'function') {
        try { await opts.onRefused(rule); } catch { /* remembering is best-effort */ }
    }
    return usable(r);
}

/** The hard-floor line a failed run was refused under ('minors', 'non_consensual', …), or null. */
function refusalRule(r) {
    const err = r && r.error;
    if (!err || err.code !== 'policy.floor_refused') return null;
    return err.rule || (/"rule":"([a-z_]+)"/.exec(String(err.detail || '')) || [])[1] || 'floor';
}

/** EntityRef for the Live user a spend is attributed to (Live's per-streamer budgets). */
function ownerRef(ownerUserId) {
    const id = parseInt(ownerUserId, 10);
    return id > 0 ? { service: 'live', type: 'user', id: String(id) } : undefined;
}

/**
 * One generated picture through the Exchange-compatible image endpoint (the API's own image route):
 * { prompt, model?, size?, n?, maxCostUsd?, idempotencyKey?, timeoutMs? } → { ok, b64|url, model, cost_usd, run_id }
 * or { ok:false, status, code, detail, retry_after_seconds }. The endpoint routes the named model and applies the
 * network's quotas; the Idempotency-Key header makes a retry the same run. It is the same ai.image workflow the
 * /api/v1/image route runs, so the answer has the same shape.
 */
const IMAGE_PATH = ['/v1', 'images', 'generations'].join('/');

async function image(o = {}) {
    if (!enabled()) return { ok: false, status: 0, code: 'ai.disabled', detail: 'AI is off' };
    const body = { prompt: String(o.prompt || ''), n: Math.max(1, Math.min(4, Number(o.n) || 1)), response_format: 'b64_json' };
    if (o.model) body.model = String(o.model).slice(0, 200);
    if (o.size) body.size = String(o.size);
    if (o.task) body.task = String(o.task).slice(0, 120);
    if (o.maxCostUsd != null && Number.isFinite(Number(o.maxCostUsd)) && Number(o.maxCostUsd) >= 0) body.max_cost_usd = Number(o.maxCostUsd);
    const idem = o.idempotencyKey ? String(o.idempotencyKey).slice(0, 200) : '';
    const once = async (retried = false) => {
        let headers;
        try { headers = await principal.serviceHeaders(AUDIENCE); } catch (e) { warn(`no service token for ${AUDIENCE}: ${e.message}`); return { ok: false, status: 0, code: 'ai.no_token', detail: e.message }; }
        let res;
        try {
            res = await fetch(`${baseUrl()}${IMAGE_PATH}`, {
                method: 'POST',
                headers: { ...headers, Accept: 'application/json', 'Content-Type': 'application/json', ...(idem ? { 'Idempotency-Key': idem } : {}) },
                body: JSON.stringify(body),
                signal: AbortSignal.timeout(Math.max(10_000, Math.min(300_000, Number(o.timeoutMs) || 150000))),
            });
        } catch (e) {
            // A timeout or a broken connection: the request may have gone out and the run may still be making (and be
            // paid for) the picture under the same key. Only a connection never made sent nothing (mayHaveSent).
            const timedOut = !!e && (e.name === 'TimeoutError' || e.name === 'AbortError');
            const sent = timedOut || mayHaveSent(e);
            return { ok: false, status: 0, code: timedOut ? 'ai.timeout' : sent ? 'ai.connection_lost' : 'ai.unreachable', detail: String(e && e.message || e).slice(0, 400), in_flight: sent };
        }
        if (res.status === 401 && !retried) { principal.invalidate(AUDIENCE); return await once(true); }
        const json = await res.json().catch(() => null);
        if (!res.ok || !json || !Array.isArray(json.data)) {
            const err = (json && (json.error && typeof json.error === 'object' ? json.error : json)) || {};
            const own = !!(err.code || (json && json.code));
            const code = String(err.code || (json && json.code) || (res.ok ? 'ai.unreadable' : 'ai.image_failed')).slice(0, 80);
            return {
                ok: false, status: res.status, code,
                detail: String(err.message || err.detail || `HTTP ${res.status}`).slice(0, 400),
                retry_after_seconds: Number(res.headers.get('retry-after')) || Number(err.retry_after_seconds) || null,
                // Not over, or not known to be (AI-ROUTE-02): AI's image route answers a run still running after its wait
                // as 504 run.timeout, or as 503 run.failed with no error of the run's own; a 5xx without AI's own code
                // is a gateway's; a 2xx that cannot be read was made (and paid for). The same key gets it back.
                in_flight: res.ok || res.status === 504 || code === 'run.timeout' || (res.status === 503 && code === 'run.failed') || (res.status >= 500 && !own),
            };
        }
        const img = json.data.find((d) => d && (d.b64_json || d.url));
        // The run's own cost as AI reported it (x_openvibe.cost_usd); cost_measured is false when it reported none,
        // so the caller never books a picture as free because a number was missing.
        const cost = reportedCost(json.x_openvibe && json.x_openvibe.cost_usd);
        const runId = (json.x_openvibe && json.x_openvibe.run_id) || json.id || null;
        // ran: the run succeeded (and may be paid for) without a picture in it.
        if (!img) return { ok: false, status: 502, code: 'output.invalid', detail: 'no image was returned', cost_usd: cost, cost_measured: cost !== null, run_id: runId, ran: true };
        return {
            ok: true, b64: img.b64_json || null, url: img.url || null, model: json.model || null,
            cost_usd: cost === null ? 0 : cost, cost_measured: cost !== null, run_id: runId,
        };
    };
    return await once();
}

/**
 * An image for a workflow input. OpenVibe.Media URLs stay URLs (the service fetches only
 * allow-listed OpenVibe hosts); files, buffers and any other URL are downscaled here, as before,
 * and sent inline.
 */
async function imageInput(image, { toVisionJpeg, maxWidth = 1024 } = {}) {
    if (!image) return null;
    if (typeof image === 'string' && /^https:\/\/openvibe\.media\//i.test(image)) return { url: image, max_width: maxWidth };
    const dataUrl = toVisionJpeg ? await toVisionJpeg(image, { maxWidth, quality: 78 }) : (typeof image === 'string' && image.startsWith('data:') ? image : null);
    return dataUrl ? { data_url: dataUrl, max_width: maxWidth } : null;
}

/**
 * llm.complete() through the service. An optional durable idempotencyKey identifies one run.
 * Returns { text, json, usage, model, provider, shared, latencyMs, cost } or null.
 */
async function complete(o = {}, { toVisionJpeg } = {}) {
    const idempotencyKey = o.idempotencyKey;
    // An invalid explicit key is not permission to charge for a new unkeyed run.
    if (idempotencyKey !== undefined && (typeof idempotencyKey !== 'string' || !/^[A-Za-z0-9._:-]{8,128}$/.test(idempotencyKey))) return null;
    const role = ROLES.includes(o.role) ? o.role : 'legacy';
    let image = null;
    if (o.image) {
        image = await imageInput(o.image, { toVisionJpeg, maxWidth: o.imageMaxWidth || 1024 });
        if (!image) return null;
    }
    const system = typeof o.system === 'string' ? o.system
        : Array.isArray(o.system) ? o.system.filter(x => x && String(x.text || '').trim()).map(x => ({ text: String(x.text), cache: Boolean(x.cache) })) : undefined;
    const input = {
        role, kind: o.kind ? String(o.kind).slice(0, 64) : undefined, source: o.source ? String(o.source).slice(0, 64) : undefined,
        system: system && system.length ? system : undefined,
        messages: Array.isArray(o.messages) && o.messages.length ? o.messages.filter(m => m && m.role).map(m => ({ role: m.role === 'assistant' ? 'assistant' : 'user', content: m.content })) : undefined,
        user: o.user != null ? String(o.user) : undefined,
        image: image || undefined,
        json: o.json ? { name: o.json.name, schema: o.json.schema, strict: o.json.strict, description: o.json.description } : undefined,
        max_tokens: Math.max(1, Math.round(o.maxTokens || 400)),
        temperature: o.temperature == null ? undefined : o.temperature,
        timeout_ms: o.timeoutMs ? Math.max(1000, Math.min(120000, o.timeoutMs)) : undefined,
        cache_key: o.cacheKey ? String(o.cacheKey).slice(0, 128) : undefined,
    };
    if (!input.user && !input.messages) input.user = '';
    const started = Date.now();
    const r = await run(workflowFor(o.kind), input, { attribution: ownerRef(o.ownerUserId), idempotencyKey,
        waitMs: Math.max(30000, (o.timeoutMs || 30000) * 2), credentialSubject: o.credentialSubject || null });
    const out = usable(r);
    if (!out) return null;
    const usage = { input: (r.usage && r.usage.tokens_in) || 0, output: (r.usage && r.usage.tokens_out) || 0, cached: 0 };
    return {
        text: typeof out.text === 'string' ? out.text : '',
        json: out.json || null,
        usage,
        model: (r.provenance && r.provenance.model) || null,
        provider: o.credentialSubject ? 'byo' : 'openvibe-ai',
        shared: !o.credentialSubject,
        latencyMs: Date.now() - started,
        cost: (r.usage && r.usage.cost_usd) || 0,
        serviceTier: r.service_tier || null,   // the tier AI says the run really ran on (ai_usage.service_tier)
        runId: r.id,
        workflow: r.workflow && r.workflow.key,
    };
}

module.exports = {
    refusalRule, enabled, run, runOutcome, getRun, cancelRun, postAudioRoute, structured, complete, image, usable, meter, imageInput, ownerRef, workflowFor, setRecorder, lastProblem, KIND_TO_WORKFLOW, AUDIENCE,
    mayHaveSent, reportedCost };
