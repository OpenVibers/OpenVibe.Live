'use strict';
/**
 * AI viewers V2 — moments (plan-ai-viewers-1219 §1).
 *
 * One stream of scored events from every source Live already has. A moment exists only when something happens:
 * a speech question/joke/exclamation/story (or a named topic), an audio cue, a vision *change* or new on-screen text
 * (never a repeated description), a real-chat question/mention/raid/follow, a highlight, a milestone, or a manual
 * nudge. Only a moment whose score reaches the threshold wakes the director; a quiet stream produces none.
 *
 *   const gate = createMomentGate({ threshold: 45, now });
 *   const moment = gate.push(streamId, event);   // { id, source, kind, score, salience, at, ... } | null
 *
 * Sources and kinds match the director's qualified pairs (openvibe-shared's moment gate):
 *   speech: question | joke | exclamation | story    audio: sound
 *   vision: scene_change | ocr                       chat: question | mention | raid | follow
 *   highlight: salient                               milestone: milestone       manual: nudge
 * `score` is 0–100 and `salience` is score / 100, the shape the planner evidence accepts. Never throws on malformed
 * events; unknown sources or low scores answer null.
 */

const MOMENT_KINDS = Object.freeze({
    speech: Object.freeze(['question', 'joke', 'exclamation', 'story']),
    audio: Object.freeze(['sound']),
    vision: Object.freeze(['scene_change', 'ocr']),
    chat: Object.freeze(['question', 'mention', 'raid', 'follow']),
    highlight: Object.freeze(['salient']),
    milestone: Object.freeze(['milestone']),
    manual: Object.freeze(['nudge']),
});
const THRESHOLD = 45;
const MAX_STREAMS = 500;

const clip = (value, n) => String(value == null ? '' : value).replace(/\s+/g, ' ').trim().slice(0, n);
const num = (value) => typeof value === 'number' && Number.isFinite(value) ? value : null;
const clampScore = (value) => Math.max(0, Math.min(100, Math.round(Number(value) || 0)));
const sourceOf = (event) => {
    const raw = String(event && (event.source || (event.type === 'transcript' ? 'speech' : event.type)) || '').toLowerCase();
    return raw === 'transcript' ? 'speech' : raw;
};
const textOf = (event) => clip(event && (event.text != null ? event.text : event.message != null ? event.message : ''), 500);
const allowedKind = (source, kind) => !!(MOMENT_KINDS[source] && kind && MOMENT_KINDS[source].includes(kind));

/** Classify a speech line as a notable kind, or null for ordinary talk (it does not wake the director). */
function speechKind(text, { topic = null, tags = [] } = {}) {
    const t = clip(text, 500);
    if (!t) return null;
    if (/\?\s*$/.test(t) || /^(?:who|what|when|where|why|how|which|whose|did|do|does|is|are|was|were|can|could|will|would|should|have|has|had|may|might|isn't|aren't|don't|doesn't|won't|can't)\b/i.test(t)) return 'question';
    if (/\b(?:lol|lmao|rofl|haha+|hehe|joke|joking|kidding|pun|funny)\b/i.test(t)) return 'joke';
    if (/!/.test(t) || /\b[A-Z]{3,}\b/.test(t)) return 'exclamation';
    if (/\b(?:yesterday|last (?:night|week|time|month)|one time|remember when|back in|when i was|used to|earlier today|so i)\b/i.test(t)
        || t.split(/\s+/).length >= 20) return 'story';
    // A named topic (a tag or an explicit topic from transcript metadata) is worth a look even without a cue word.
    if (topic || (Array.isArray(tags) && tags.some((x) => clip(x, 60)))) return 'story';
    return null;
}

/** Classify one incoming event into { source, kind, score, detail? } or null when it is not a moment. Pure. */
function classifyEvent(event) {
    if (!event || typeof event !== 'object' || Array.isArray(event)) return null;
    const source = sourceOf(event);
    if (!MOMENT_KINDS[source]) return null;
    const text = textOf(event);
    const explicit = typeof event.kind === 'string' && event.kind ? event.kind.toLowerCase() : null;

    if (source === 'speech') {
        const kind = explicit && allowedKind('speech', explicit) ? explicit : speechKind(text, { topic: event.topic, tags: event.tags });
        if (!kind) return null;
        let score = { question: 46, joke: 52, exclamation: 46, story: 50 }[kind];
        if (kind === 'question' && /\?/.test(text)) score += 2;
        if (kind === 'exclamation' && (/!{2,}|[A-Z]{4,}/.test(text))) score += 2;
        return { source, kind, score: clampScore(score) };
    }
    if (source === 'audio') {
        const kind = explicit && allowedKind('audio', explicit) ? explicit : 'sound';
        const label = clip(event.label || text, 80);
        if (!label) return null;
        const conf = num(event.confidence);
        if (conf != null && conf < 0.25) return null;
        const c = Math.max(0, Math.min(1, conf == null ? 0.5 : conf));
        return { source, kind, score: clampScore(35 + 30 * c), detail: { label, confidence: c } };
    }
    if (source === 'vision') {
        const ocrText = Array.isArray(event.ocr) ? event.ocr.map((x) => clip(x, 240)).filter(Boolean).join(' ') : clip(event.ocr, 480);
        const kind = explicit && allowedKind('vision', explicit) ? explicit : (ocrText ? 'ocr' : 'scene_change');
        if ((kind === 'scene_change' || kind === 'ocr') && event.visualChange === false) return null;
        if (kind === 'ocr' && !ocrText && !text) return null;
        if (kind === 'scene_change' && !text && !(Array.isArray(event.tags) && event.tags.length)) return null;
        let score = kind === 'ocr' ? 52 : 46;
        if (kind === 'scene_change' && event.visualChange === true) score += 4;
        if (kind === 'ocr' && /\d|[A-Z]{3,}/.test(ocrText || text)) score += 3;
        return { source, kind, score: clampScore(score), detail: { text, ocr: ocrText || null, visualChange: event.visualChange === true } };
    }
    if (source === 'chat') {
        if (event.isBot || event.is_ai || event.source_platform === 'ai' || event.fromAi) return null;
        let kind = explicit && allowedKind('chat', explicit) ? explicit : null;
        if (!kind) {
            if (/\?\s*$/.test(text) || /^(?:who|what|when|where|why|how|which|did|do|does|is|are|was|were|can|could|will|would|should)\b/i.test(text)) kind = 'question';
        }
        if (!kind) return null;
        let score = { question: 45, mention: 48, raid: 60, follow: 50 }[kind];
        if (kind === 'question' && /\?/.test(text)) score += 2;
        return { source, kind, score: clampScore(score) };
    }
    if (source === 'highlight') {
        const kind = explicit && allowedKind('highlight', explicit) ? explicit : 'salient';
        let salience = num(event.salience);
        if (salience != null && salience > 1) salience = salience / 100;
        if (salience == null) salience = num(event.confidence);
        if (salience == null) salience = num(event.score) != null && event.score <= 100 ? event.score / 100 : null;
        const s = Math.max(0, Math.min(1, salience == null ? 0.5 : salience));
        return { source, kind, score: clampScore(40 + 30 * s), detail: { salience: s } };
    }
    if (source === 'milestone') {
        const kind = explicit && allowedKind('milestone', explicit) ? explicit : 'milestone';
        if (!text && !clip(event.label, 80)) return null;
        return { source, kind, score: 55, detail: { label: clip(event.label || text, 80) } };
    }
    if (source === 'manual') {
        const kind = explicit && allowedKind('manual', explicit) ? explicit : 'nudge';
        return { source, kind, score: 55 };
    }
    return null;
}

const visionKey = (event) => {
    const ocr = Array.isArray(event.ocr) ? event.ocr.map((x) => clip(x, 240)).join(' ') : clip(event.ocr, 480);
    return `${ocr ? 'ocr' : 'scene'}:${clip(event.kind || '', 24)}:${clip(event.text, 240).toLowerCase()}:${ocr.toLowerCase()}:${(Array.isArray(event.tags) ? event.tags : []).map((x) => clip(x, 60).toLowerCase()).join(',')}`;
};

class MomentGate {
    constructor({ threshold = THRESHOLD, now = Date.now, maxStreams = MAX_STREAMS } = {}) {
        this.threshold = Math.max(0, Math.min(100, Number(threshold) || 0));
        this.now = typeof now === 'function' ? now : Date.now;
        this.maxStreams = Math.max(1, Number(maxStreams) || MAX_STREAMS);
        this.seq = 0;
        this.streams = new Map();   // streamId → { visionKey }
    }

    /** One event from any source; → a scored moment or null. Quiet streams produce null. */
    push(streamId, event, { at = null } = {}) {
        try {
            const key = streamId == null ? '' : String(streamId);
            if (!key) return null;
            const cls = classifyEvent(event);
            if (!cls || cls.score < this.threshold) {
                if (cls && cls.source === 'vision') {
                    // A below-threshold vision event still counts as seen so the same description is not re-scored later.
                    const state = this.streams.get(key) || {};
                    state.visionKey = visionKey(event);
                    this.streams.set(key, state);
                    this._trim();
                }
                return null;
            }
            if (cls.source === 'vision') {
                const state = this.streams.get(key) || {};
                const vk = visionKey(event);
                // Vision reacts to changes, not repeated polls: an unchanged description is not a new moment unless the
                // producer explicitly marked this frame as a change (visualChange: true).
                if (event.visualChange !== true && state.visionKey === vk) return null;
                state.visionKey = vk;
                this.streams.set(key, state);
                this._trim();
            }
            const ts = num(at) != null ? at : num(event.at) != null ? event.at
                : num(event.at_ms) != null ? event.at_ms : num(event.timestamp) != null ? event.timestamp : this.now();
            const text = textOf(event);
            const id = event.id != null && String(event.id).trim() ? clip(event.id, 80) : `mom_${++this.seq}`;
            const score = clampScore(cls.score);
            const moment = {
                id, streamId: key, source: cls.source, kind: cls.kind, score, salience: score / 100, at: ts,
            };
            if (text) moment.text = text.slice(0, 240);
            if (cls.detail && cls.detail.label) moment.label = cls.detail.label;
            if (cls.detail && cls.detail.confidence != null) moment.confidence = cls.detail.confidence;
            if (cls.detail && cls.detail.ocr) moment.ocr = cls.detail.ocr.slice(0, 240);
            if (Array.isArray(event.tags) && event.tags.length) moment.tags = event.tags.slice(0, 8).map((x) => clip(x, 60)).filter(Boolean);
            if (cls.source === 'vision') moment.visualChange = event.visualChange === true;
            return moment;
        } catch { return null; }
    }

    forget(streamId) { this.streams.delete(String(streamId == null ? '' : streamId)); }
    clear() { this.streams.clear(); this.seq = 0; }
    _trim() {
        while (this.streams.size > this.maxStreams) this.streams.delete(this.streams.keys().next().value);
    }
}

function createMomentGate(options = {}) { return new MomentGate(options); }

module.exports = { MOMENT_KINDS, THRESHOLD, speechKind, classifyEvent, MomentGate, createMomentGate };
