'use strict';
/**
 * Live speech-to-text on the shared node (plan §AD.21b item 6). Each 10 s live segment used to be decoded by
 * Parakeet on production's four cores, about half a core per live stream. With ASR_RUN_URL, ASR_RUN_SUBJECT and
 * ASR_RUN_PROJECT set, the live lane sends the segment's WAV to OpenVibe.Run instead, as a job of the node's
 * `openvibe-asr` function (the same parakeet-cli and model; 1.5 s for 11 s of speech on four of the node's eight
 * cores). The job runs for the operator (X-OV-Subject) in their project (X-OV-Project), with Live's Network
 * service token (run.job.submit, run.job.read). Its answer is parakeet-cli's own per-token output, which
 * transcribe.js parses exactly as it does a local run.
 *
 * Any failure (not configured, a restore drill, the token, Run, an unplaced or failed job, a timeout) answers
 * { ok: false } and the caller decodes locally as before; after a failure the next five minutes stay local, so a
 * Run outage costs one segment's wait, not every segment's.
 *
 * The same sound is never worked out twice (plan-captions-1223 §3): an answer is kept 7 days under the sound's sha256,
 * the node's function and version, the language and the options, and a decode of the same piece (a retry, a restart)
 * gets it back with no job. Only a finished job's answer is kept: a failure is never remembered as an answer.
 *
 * A timed piece (words: true, live-pieces.js) needs parakeet's tokens. For it an answer with none (the node heard
 * nothing in a voiced piece) is neither kept nor taken from the cache, and the next decode of that sound asks for a new
 * job: Run gives back the same job for the same idempotency key, so the key carries the count of such answers so far
 * (kept beside the answer, so a restart or another host counts on).
 *
 *   createAsrRun({ env, fetchImpl, tokens, now, sleep, cache }) → { configured(), decode(wavPath, { timeoutMs, language, words }) }
 *   decode → { ok: true, stderr, ms, job, cached } | { ok: false, error }
 */
const fs = require('fs');
const crypto = require('crypto');

const USER_RE = /^usr_[0-9A-HJKMNP-TV-Z]{26}$/;
const PROJECT_RE = /^prj_[0-9A-HJKMNP-TV-Z]{26}$/;
const MAX_WAV = 360 * 1024;             // the node's function takes at most this; a 10 s 16 kHz mono segment is 320 KB
const POLL_MS = 250;
const COOL_MS = 5 * 60 * 1000;
const DONE = new Set(['succeeded', 'failed', 'cancelled', 'expired']);
const ARTIFACT = { name: 'openvibe-asr', version: '1.0.0' };
const THREADS = 4;
const CACHE_SEC = 7 * 24 * 3600;
// parakeet-cli's per-token lines are all transcribe.js reads; the model's load log is not worth keeping 7 days.
const keepTokens = (stderr) => String(stderr).split('\n').filter((l) => /\bt0=\s*-?\d+\s+t1=/.test(l)).join('\n');

function drill() { try { return require('../drill').enabled; } catch { return false; } }

/** May a live segment the node missed decode on this host? LIVE_ASR_LOCAL_FALLBACK=off (the owner, 11-18: heavy work
 *  runs on the shared node via Link, not on production) says no: that segment is lost, and the next one asks the node
 *  again at once, with no cooldown. */
function localFallback(env) { return !/^(off|0|false|no)$/i.test(String((env || {}).LIVE_ASR_LOCAL_FALLBACK || '').trim()); }

function settingsOf(env) {
    const url = String(env.ASR_RUN_URL || '').replace(/\/+$/, '');
    const subject = String(env.ASR_RUN_SUBJECT || '');
    const project = String(env.ASR_RUN_PROJECT || '');
    if (!/^https?:\/\/[^/\s]+$/.test(url) || !USER_RE.test(subject) || !PROJECT_RE.test(project)) return null;
    return { url, subject, project };
}

function defaultTokens(env) {
    const clientSecret = env.OV_OAUTH_CLIENT_SECRET || '';
    if (!clientSecret) return null;
    const { createServiceTokenClient } = require('openvibe-sdk/auth');
    const networkInternalUrl = String(env.OV_NETWORK_INTERNAL_URL || 'http://127.0.0.1:4000').replace(/\/+$/, '');
    return createServiceTokenClient({
        tokenUrl: `${networkInternalUrl}/oauth/token`, clientId: env.OV_OAUTH_CLIENT_ID || 'live', clientSecret,
        audience: 'openvibe.run', scope: 'run.job.submit run.job.read',
    });
}

function createAsrRun({ env = process.env, fetchImpl = globalThis.fetch, tokens = undefined, now = Date.now, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), log = console, cache = null } = {}) {
    let client = tokens;
    const answers = cache || require('openvibe-sdk/cache').createCache({ namespace: 'live-asr', ttlSec: CACHE_SEC, memoryMax: 2000, log });
    let coolUntil = 0;
    let lastNote = '';

    const configured = () => !!settingsOf(env) && !drill();
    const tokenClient = () => {
        if (client === undefined) client = defaultTokens(env);
        return client;
    };
    const fail = (error) => {
        // With the local fallback off there is nothing to cool down for: each next segment asks the node again.
        const here = localFallback(env);
        if (here) coolUntil = now() + COOL_MS;
        if (error !== lastNote) { lastNote = error; if (log && log.warn) log.warn(`[ASR] the shared node did not decode (${error}); ${here ? 'decoding here for 5 minutes' : 'this segment is skipped (LIVE_ASR_LOCAL_FALLBACK=off)'}`); }
        return { ok: false, error };
    };

    async function decode(wavPath, { timeoutMs = 15000, language = 'en', words = false } = {}) {
        const s = settingsOf(env);
        if (!s || drill()) return { ok: false, error: 'not configured' };
        if (now() < coolUntil) return { ok: false, error: 'cooling down after a failure' };
        const tc = tokenClient();
        if (!tc) return fail('OV_OAUTH_CLIENT_SECRET is not set');
        let wav;
        try { wav = fs.readFileSync(wavPath); } catch (e) { return { ok: false, error: `cannot read the segment: ${e.code || e.message}` }; }
        if (!wav.length || wav.length > MAX_WAV) return { ok: false, error: `the segment is ${wav.length} bytes, over ${MAX_WAV}` };
        const sha = crypto.createHash('sha256').update(wav).digest('hex');
        const key = `${sha}:${ARTIFACT.name}@${ARTIFACT.version}:${String(language || 'en').toLowerCase()}:threads=${THREADS}`;
        const hit = await answers.get(key);
        const kept = hit && typeof hit.stderr === 'string';
        if (kept && (!words || hit.stderr)) return { ok: true, stderr: hit.stderr, ms: 0, job: hit.job || null, cached: true };
        // A timed piece's earlier answers with no tokens: that many jobs of this sound are done and empty, so this one
        // is a new job. A tokenless answer kept by a caller without words was such a job too.
        let empties = 0;
        if (words) {
            const seen = await answers.get(`${key}:empty`);
            empties = Math.max(kept ? 1 : 0, Math.min(999, Math.floor(Number(seen && seen.count) || 0)));
        }
        const deadline = now() + timeoutMs;
        const call = async (method, path, body) => {
            const headers = { Accept: 'application/json', Authorization: `Bearer ${await tc.getToken()}`, 'X-OV-Subject': s.subject, 'X-OV-Project': s.project };
            if (body) headers['Content-Type'] = 'application/json';
            const res = await fetchImpl(`${s.url}${path}`, { method, headers, body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(Math.max(1000, Math.min(10000, deadline - now()))) });
            if (res.status === 401 && tc.invalidate) tc.invalidate();
            const doc = await res.json().catch(() => null);
            return { status: res.status, doc };
        };
        const t0 = now();
        try {
            const body = {
                class: 'linux', artifact: ARTIFACT,
                args: { audio_b64: wav.toString('base64'), threads: THREADS }, egress: 'none',
                requirements: { kind: 'live.asr', mobility: 'job', latency_class: 'interactive', objective: 'balanced', trust: ['first-party', 'user-owned'] },
                limits: { wall_ms: 60000, cpu_ms: 240000, mem_bytes: 2 * 1024 * 1024 * 1024 },
                ttl_ms: 30000,
                idempotency_key: `live-asr:${sha.slice(0, 32)}${empties ? `:${empties}` : ''}`,
            };
            const sub = await call('POST', '/api/v1/jobs', body);
            const id = sub.doc && (sub.doc.id || (sub.doc.job && sub.doc.job.id));
            if (!(sub.status === 200 || sub.status === 201) || !id) return fail(`Run answered ${sub.status}${sub.doc && sub.doc.code ? ` ${sub.doc.code}` : ''}`);
            for (;;) {
                if (now() >= deadline) return fail(`no answer within ${Math.round(timeoutMs / 1000)} s`);
                await sleep(POLL_MS);
                const r = await call('GET', `/api/v1/jobs/${encodeURIComponent(id)}`);
                const j = r.doc && (r.doc.state ? r.doc : r.doc.job);
                if (!j || !DONE.has(j.state)) continue;
                const result = j.result && typeof j.result === 'object' ? j.result : null;
                if (j.state !== 'succeeded' || !result || result.code !== 0 || typeof result.stderr !== 'string') {
                    return fail(`the job ended ${j.state}${j.error && j.error.code ? ` (${j.error.code})` : ''}${result && result.code ? `, exit ${result.code}` : ''}`);
                }
                lastNote = '';
                const heard = keepTokens(result.stderr);
                if (words && !heard) await answers.set(`${key}:empty`, { count: empties + 1 });
                else await answers.set(key, { stderr: heard, job: id });
                return { ok: true, stderr: result.stderr, ms: now() - t0, job: id, cached: false };
            }
        } catch (e) {
            return fail(e && e.name === 'TimeoutError' ? 'Run did not answer in time' : `Run unreachable: ${(e && e.message) || e}`);
        }
    }

    return { configured, decode, localFallback: () => localFallback(env) };
}

let shared = null;
/** The process's own instance, made on first use (nothing at module load). */
function asrRun() {
    if (!shared) shared = createAsrRun();
    return shared;
}

module.exports = { createAsrRun, asrRun, settingsOf, localFallback, MAX_WAV, COOL_MS };
