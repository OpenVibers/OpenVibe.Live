/**
 * AI viewers: what still goes to a server when the streamer's own computer answers, and the switch
 * "Nothing leaves this computer" (settings_json.local_only, off by default; change list 10).
 *
 * STEPS is every step of an AI viewer job that reaches a server. Each gate reads it right before its send:
 *   think      viewers/ai-run.js viewerRun (director plan, fast reply, memory fold, clone brief), budget.budgetStatus;
 *              a prompt that carries speech or frame text says so (carries: ['hear', 'see']) and is refused once the
 *              switch is on, even on the person's own computer: it was built while those senses were allowed
 *   hear       context.heardBlock (the live transcript and sounds put in the context)
 *   see        context.seenBlock (the frame description), context.wantFreshFrame (a new frame for the site's vision; its
 *              guard, senseNow, runs again in stream-memory-job before the vision call and inside its request after
 *              the frame's conversion, the hearing, the store and the overview rollup; the capture posts no live paste);
 *              with hear, context.stablePrefix (the session's AI title, overview and inferred category)
 *   voice      poster.post (Chat speaks the line; asked again right before each attempt of Chat's ingress, retries too)
 *   powerchat  poster.forwardToPowerChat (checked again inside powerchat-oauth.apiRequest right before each POST)
 * A sense the streamer turned off (hear_enabled false, vision_policy 'off') is out of use (inUse): the context leaves its
 * text out, so the words below can leave it unnamed.
 * The dashboard's words are made from the same table (describe), so the panel cannot name a step the gates
 * do not know. test/ai-viewers-local-only.test.js fails when a new outbound call in the AI viewers is not one of them.
 *
 * With the switch on, a step runs only when it can run on the person's own computer: thinking, when their AI source is
 * a model on their computer (provider node, reached through OpenVibe.AI and their OpenVibe Link). Every other step
 * rests. A config that cannot be read counts as the switch on: an error never lets a step out.
 */
'use strict';
const db = require('../../db/database');

const STEPS = Object.freeze([
    { key: 'think', name: 'Chat lines and memories', sends: 'the chat context (recent chat, your title, what the viewers remember) goes through OpenVibe.AI and your OpenVibe Link to reach your computer', local: (source) => source === 'computer', inUse: () => true },
    { key: 'hear', name: 'Hearing the stream', sends: 'speech to text: the site writes out what is said on stream', local: () => false, inUse: (s) => s.hear_enabled !== false },
    { key: 'see', name: 'Looking at the screen', sends: "pictures: the site's vision describes frames of your stream", local: () => false, inUse: (s) => s.vision_policy !== 'off' },
    { key: 'voice', name: 'Reading lines aloud', sends: 'the voice: OpenVibe.Chat speaks the lines', local: () => false, inUse: (s) => s.tts_enabled !== false },
    { key: 'powerchat', name: 'Lines on your PowerChat overlay', sends: 'PowerChat gets the lines for your overlay', local: () => false, inUse: (s) => s.powerchat_forward !== false },
]);
const BY_KEY = new Map(STEPS.map((s) => [s.key, s]));

function _row(cfg) {
    try { return (JSON.parse((cfg && cfg.settings_json) || '{}') || {}); } catch { return null; }
}

/** shared (the site's AI) | key (their own provider key) | computer (a model on their own computer). */
function sourceOf(cfg) {
    if (!cfg || cfg.use_shared_key) return 'shared';
    const row = _row(cfg);
    return row && row.byo && row.byo.provider === 'node' ? 'computer' : 'key';
}

/** The switch, from the channel's own row only (an unreadable row counts as on). */
function switchOn(cfg) {
    if (!cfg) return true;
    const row = _row(cfg);
    return row === null ? true : row.local_only === true;
}

/** May this step reach a server for this config? An unknown step never may while the switch is on. */
function allows(key, cfg) {
    if (!switchOn(cfg)) return true;
    const step = BY_KEY.get(key);
    return !!(step && step.local(sourceOf(cfg)));
}

/** The channel's config now: {} when nothing was ever saved (nobody turned the switch on), null when the read failed. */
async function _read(userId) {
    try { return await db.getChannelAiConfig(userId) || {}; } catch { return null; }
}

/** The same, on the channel's config read now (right before a send); a failed read refuses. */
async function allowsNow(userId, key) {
    if (userId == null) return true;
    return allows(key, await _read(userId));
}

/** Is this step in use under these settings? An unknown step is (so its data is never assumed absent). */
function inUse(key, settings) {
    const step = BY_KEY.get(key);
    return !step || !!step.inUse(settings || {});
}

/** The channel's settings on this config (null when they cannot be read: an error is never "in use" nor "off"). */
async function _settings(userId, cfg) {
    if (!cfg) return null;
    try { return await require('./settings').getSettings(userId, cfg); } catch { return null; }
}

/**
 * The settings resolved on cfg, and the config read once more after they resolved (getSettings awaits the admin
 * defaults and limits): a "Never", hearing off or the switch saved during those awaits is in the second read, so the
 * answer is the settings only while both reads are the same row; a changed row or a failed read is null (refuse).
 */
async function _settingsStill(userId, cfg) {
    const settings = await _settings(userId, cfg);
    if (!settings) return null;
    const again = await _read(userId);
    return again && JSON.stringify(again) === JSON.stringify(cfg) ? settings : null;
}

/**
 * A model run: with the switch on, only on the person's own credential while their AI source is their computer, and
 * only when the prompt carries no step that may not leave (carries: the step keys whose data is in the input). With
 * the switch on or off, a sense the streamer has turned off since the prompt was built (vision Never, hearing off) is
 * refused too: its text was taken in while it was allowed and must not leave now. Settings that cannot be read refuse.
 * carries null is a caller that does not say: with the switch on it counts as carrying speech and frames; with the
 * switch off nothing is known to be in it that may not leave, and it runs as it did before there was a switch.
 */
async function allowsRunNow(userId, ownCredential, carries = null) {
    if (userId == null) return true;
    const cfg = await _read(userId), on = switchOn(cfg);
    const keys = carries || (on ? ['hear', 'see'] : []);
    if (on) {
        if (!ownCredential || !allows('think', cfg)) return false;
        if (!keys.every((key) => allows(key, cfg))) return false;
    }
    if (!keys.length) return true;
    const settings = await _settingsStill(userId, cfg);
    return !!settings && keys.every((key) => inUse(key, settings));
}

/**
 * May a sense step leave now: allowed by the switch and still in use under the channel's settings, both read now
 * (the frame capture an AI viewer asked for checks it right before each of its sends). A failed read refuses.
 */
async function senseNow(userId, key) {
    if (userId == null) return true;
    const cfg = await _read(userId);
    if (!allows(key, cfg)) return false;
    const settings = await _settingsStill(userId, cfg);
    return !!settings && inUse(key, settings);
}

function _list(parts) {
    if (parts.length <= 1) return parts.join('');
    return `${parts.slice(0, -1).join(', ')} and ${parts[parts.length - 1]}`;
}

/**
 * The panel's words. still_sent: what goes to a server when the local model answers (with the switch on, only what
 * is allowed); resting: the features that rest because of the switch.
 */
function describe(cfg, settings = {}) {
    const on = switchOn(cfg);
    const source = sourceOf(cfg);
    const used = STEPS.filter((s) => s.inUse(settings || {}));
    const stillSent = used.filter((s) => !on || s.local('computer')).map((s) => s.sends);
    const resting = on ? used.filter((s) => !s.local(source)).map((s) => s.name) : [];
    const sentence = stillSent.length
        ? `When your computer answers, this still goes to a server: ${stillSent.join('; ')}.`
        : 'When your computer answers, nothing else goes to a server.';
    const restingSentence = !on ? '' : source !== 'computer'
        ? 'Your AI viewers rest: their AI source is not your computer.'
        : resting.length ? `Resting so nothing leaves: ${_list(resting)}.` : '';
    return { on, source, still_sent: stillSent, resting, sentence, resting_sentence: restingSentence };
}

module.exports = { STEPS, sourceOf, switchOn, allows, inUse, allowsNow, allowsRunNow, senseNow, describe };
