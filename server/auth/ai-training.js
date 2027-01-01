'use strict';
/**
 * A channel owner's "Use my public posts for AI training" switch (OpenVibe.Network), for the pages Live shows about
 * them: the channel page (the live stream's page too) and its sections, a stream slot, the after-show report, and
 * their Markdown twins, and the RSS/Atom feeds that list them (../seo/feeds.js: Content-Signal ai-train=no and noai).
 * Off means those pages say noai, noimageai (robots meta and X-Robots-Tag) and the twin says
 * ai-train=no (openvibe-shared 4.505.0 `train: false`). The pages stay public and indexed.
 *
 *   trainNow(subject)  → undefined while LIVE_AI_TRAINING_SIGNALS is not on (pages say nothing new), else true only
 *                        when the owner's switch is known to be on. At once, from the answer kept here: a page never
 *                        waits on Network. A person not known yet is off, and asked in the background.
 *   onEvent(event)     network.ai_training.changed@1 from POST /internal/network-events (./network-events.js)
 *
 * The reader is openvibe-sdk/ai-training (its header is the guide): the newest revision wins, a failed read keeps what
 * it knew, and a person it cannot read is off. Its token is Live's client-credentials token for audience
 * openvibe.network with Network's grant network.ai_training.read. Without OV_OAUTH_CLIENT_SECRET, in a restore drill or
 * while Network does not answer, everybody it does not know is off.
 *
 * `kept` holds what the last finished read said per person. A page says yes only when that read said yes AND the
 * reader still holds an "on" (an event that turned it off since wins at once). An event that changed something clears
 * the person's kept answer and asks the reader again, so an "on" is believed only once the reader itself would answer it.
 */
const SUBJECT_RE = /^usr_[0-9A-HJKMNP-TV-Z]{26}$/;
const MAX_KEPT = 50_000;

let reader = null;
const kept = new Map();      // subject → boolean, oldest first
const reading = new Set();   // subjects with a read on its way

function enabled(env = process.env) { return String(env.LIVE_AI_TRAINING_SIGNALS || '').toLowerCase() === 'on'; }
function drill() { try { return require('../drill').enabled; } catch { return false; } }

function getReader() {
    if (reader) return reader;
    const network = String(process.env.OV_NETWORK_INTERNAL_URL || 'http://127.0.0.1:4000').replace(/\/+$/, '');
    let tokens = null;
    reader = require('openvibe-sdk/ai-training').createAiTraining({
        networkUrl: network,
        token: async () => {
            if (drill()) throw new Error('restore drill: nothing is sent');
            const clientSecret = process.env.OV_OAUTH_CLIENT_SECRET || '';
            if (!clientSecret) throw new Error('OV_OAUTH_CLIENT_SECRET is not set');
            if (!tokens) {
                const { createServiceTokenClient } = require('openvibe-sdk/auth');
                tokens = createServiceTokenClient({ tokenUrl: `${network}/oauth/token`, clientId: process.env.OV_OAUTH_CLIENT_ID || 'live', clientSecret, audience: 'openvibe.network', scope: 'network.ai_training.read' });
            }
            return await tokens.getToken();
        },
    });
    return reader;
}

/** Mount once. Only pages rendered with signals on name authors and trigger a read. */
function readerForAgentLayer() { return getReader(); }

/** Ask the reader in the background (it calls Network only when it has to); one read per person at a time. */
function refresh(subject) {
    if (reading.has(subject)) return;
    reading.add(subject);
    Promise.resolve().then(() => getReader().allowed(subject)).then((on) => {
        kept.delete(subject);
        kept.set(subject, on === true);
        while (kept.size > MAX_KEPT) kept.delete(kept.keys().next().value);
    }, () => { kept.delete(subject); }).finally(() => reading.delete(subject));
}

function trainNow(subject) {
    if (!enabled()) return undefined;
    if (typeof subject !== 'string' || !SUBJECT_RE.test(subject)) return false;   // no Network account, or a lookup that failed
    refresh(subject);
    const known = getReader().known(subject);
    return kept.get(subject) === true && !!known && known.useForTraining === true;
}

/** → 'applied' | 'stale' | 'invalid' | 'off' */
function onEvent(event) {
    if (!enabled()) return 'off';
    const out = getReader().onEvent(event);
    const subject = event && event.payload && event.payload.subject_id;
    if (out === 'applied' && typeof subject === 'string') { kept.delete(subject); refresh(subject); }
    return out;
}

/** Who owns a Live account on Network, for trainNow; null when it has none or the lookup failed (both are off). */
async function subjectOf(userId) {
    try { return await require('./identity-sync').subjectOf(userId); } catch { return null; }
}

/**
 * For a page Live writes by hand about one account (the embed, the popout): when the owner's switch is not on, the
 * X-Robots-Tag gets noai, noimageai (call it after any X-Robots-Tag of the route's own) and the HTML comes back with
 * them in its robots meta. → the HTML to send.
 */
async function signal(res, html, userId) {
    if (!enabled() || trainNow(await subjectOf(userId)) === true) return html;
    const agentLayer = require('openvibe-shared/agent-layer');
    agentLayer.noTraining(res);
    return agentLayer.noTrainingMeta(html);
}

/**
 * Everybody with a Network account, asked for in one go right after a start (server/index.js): the first visitor of a
 * channel is often a crawler, and "not known yet" told it no for people who never said no (12-24). Later answers come from
 * the events and the reader's own recheck. → how many said yes.
 */
async function warm(db = require('../db/database')) {
    if (!enabled() || drill()) return 0;
    const rows = await db.all("SELECT DISTINCT subject_id FROM linked_accounts WHERE service = 'network' AND subject_id IS NOT NULL");
    const people = rows.map((r) => r.subject_id).filter((s) => SUBJECT_RE.test(s)).slice(0, MAX_KEPT);
    const yes = new Set(await getReader().filter(people));
    for (const s of people) if (getReader().known(s)) { kept.delete(s); kept.set(s, yes.has(s)); }
    return yes.size;
}

/** Tests: forget everything (the next read builds a new reader from the env). */
function _reset() { reader = null; kept.clear(); reading.clear(); }

module.exports = { enabled, trainNow, onEvent, subjectOf, signal, warm, readerForAgentLayer, _reset };
