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

const { hasAiChatProvenance } = require('./realism-windows');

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
const MAX_OCR_ENTRIES = 8;
const MAX_OCR_ENTRY_CHARS = 240;
const MAX_OCR_CHARS = 480;
const MAX_TAGS = 8;
const MAX_TAG_CHARS = 60;

const clip = (value, n) => String(value == null ? '' : value).replace(/\s+/g, ' ').trim().slice(0, n);
/** Clip a single field before normalizing it, so a giant entry cannot make one event expensive. */
const boundedField = (value, n) => {
    if (value == null) return '';
    let s;
    try { s = String(value); } catch { return ''; }
    if (s.length > n * 8) s = s.slice(0, n * 8);
    return clip(s, n);
};
const num = (value) => typeof value === 'number' && Number.isFinite(value) ? value : null;
const clampScore = (value) => Math.max(0, Math.min(100, Math.round(Number(value) || 0)));
const sourceOf = (event) => {
    const raw = String(event && (event.source || (event.type === 'transcript' ? 'speech' : event.type)) || '').toLowerCase();
    return raw === 'transcript' ? 'speech' : raw;
};
const textOf = (event) => boundedField(event && (event.text != null ? event.text : event.message != null ? event.message : ''), 500);
const allowedKind = (source, kind) => !!(MOMENT_KINDS[source] && kind && MOMENT_KINDS[source].includes(kind));

/** Bounded OCR text: inspect at most MAX_OCR_ENTRIES entries and keep at most MAX_OCR_CHARS in total. */
function boundedOcr(value) {
    if (Array.isArray(value)) {
        const out = [];
        let total = 0;
        const limit = Math.min(value.length, MAX_OCR_ENTRIES);
        for (let i = 0; i < limit && total < MAX_OCR_CHARS; i++) {
            const sep = out.length ? 1 : 0;
            const room = Math.min(MAX_OCR_ENTRY_CHARS, MAX_OCR_CHARS - total - sep);
            if (room <= 0) break;
            const piece = boundedField(value[i], room);
            if (!piece) continue;
            if (out.length) total += 1;
            out.push(piece);
            total += piece.length;
        }
        return out.join(' ');
    }
    return boundedField(value, MAX_OCR_CHARS);
}

/** Bounded tags: at most MAX_TAGS entries, each at most MAX_TAG_CHARS. */
function boundedTags(value) {
    if (!Array.isArray(value)) return [];
    const out = [];
    const limit = Math.min(value.length, MAX_TAGS);
    for (let i = 0; i < limit; i++) {
        const tag = boundedField(value[i], MAX_TAG_CHARS);
        if (tag) out.push(tag);
    }
    return out;
}

/** Classify a speech line as a notable kind, or null for ordinary talk (it does not wake the director). */
function speechKind(text, { topic = null, tags = [] } = {}) {
    const t = boundedField(text, 500);
    if (!t) return null;
    if (/\?\s*$/.test(t) || /^(?:who|what|when|where|why|how|which|whose|did|do|does|is|are|was|were|can|could|will|would|should|have|has|had|may|might|isn't|aren't|don't|doesn't|won't|can't)\b/i.test(t)) return 'question';
    if (/\b(?:lol|lmao|rofl|haha+|hehe|joke|joking|kidding|pun|funny)\b/i.test(t)) return 'joke';
    if (/!/.test(t) || /\b[A-Z]{3,}\b/.test(t)) return 'exclamation';
    if (/\b(?:yesterday|last (?:night|week|time|month)|one time|remember when|back in|when i was|used to|earlier today|so i)\b/i.test(t)
        || t.split(/\s+/).length >= 20) return 'story';
    // A named topic (a tag or an explicit topic from transcript metadata) is worth a look even without a cue word.
    if (topic || boundedTags(tags).length) return 'story';
    return null;
}

/** Classify one incoming event into { source, kind, score, detail? } or null when it is not a moment. Pure. */
function classifyEvent(event) {
    try { return classify(event); } catch { return null; }
}

function classify(event) {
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
        const ocrText = boundedOcr(event.ocr);
        const kind = explicit && allowedKind('vision', explicit) ? explicit : (ocrText ? 'ocr' : 'scene_change');
        if ((kind === 'scene_change' || kind === 'ocr') && event.visualChange === false) return null;
        if (kind === 'ocr' && !ocrText && !text) return null;
        if (kind === 'scene_change' && !text && !boundedTags(event.tags).length) return null;
        let score = kind === 'ocr' ? 52 : 46;
        if (kind === 'scene_change' && event.visualChange === true) score += 4;
        if (kind === 'ocr' && /\d|[A-Z]{3,}/.test(ocrText || text)) score += 3;
        return { source, kind, score: clampScore(score), detail: { text, ocr: ocrText || null, visualChange: event.visualChange === true } };
    }
    if (source === 'chat') {
        // Real chat only: the realism windows' provenance set (is_bot, is_ai_viewer, from_ai, frame.is_ai, metadata.bot …).
        if (hasAiChatProvenance(event)) return null;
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
        // Known scales only: the highlight adapter (server/ai/viewers/highlights.js) emits clip-score salience
        // on the 0–1 scale, confidence is 0–1, and score (when a producer sends it directly) is 0–100.
        // A missing field is no evidence (never a default that wakes the director); an invalid present field is skipped.
        let s = null;
        if (event.salience != null) {
            const v = num(event.salience);
            if (v == null || v < 0 || v > 1) return null;
            s = v;
        } else if (event.confidence != null) {
            const v = num(event.confidence);
            if (v == null || v < 0 || v > 1) return null;
            s = v;
        } else if (event.score != null) {
            const v = num(event.score);
            if (v == null || v < 0 || v > 100) return null;
            s = v / 100;
        }
        if (s == null) return null;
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

/** Vision content keys: OCR changes are tracked separately from caption (scene) changes, using bounded normalized fields. */
const visionKey = (event, kind) => {
    const ocr = boundedOcr(event.ocr).toLowerCase();
    const caption = boundedField(textOf(event), 240).toLowerCase();
    if (kind === 'ocr' && ocr) return `ocr:${ocr}`;
    const tags = boundedTags(event.tags).map((x) => x.toLowerCase()).join(',');
    return `${kind}:${caption}:${tags}${ocr ? `:ocr:${ocr}` : ''}`;
};

class MomentGate {
    constructor(options = {}) {
        const { threshold = THRESHOLD, now = Date.now, maxStreams = MAX_STREAMS } = options && typeof options === 'object' ? options : {};
        const thresholdNum = Number(threshold);
        this.threshold = Number.isFinite(thresholdNum) ? Math.max(0, Math.min(100, thresholdNum)) : THRESHOLD;
        this.now = typeof now === 'function' ? now : Date.now;
        const rawMax = Number(maxStreams);
        const limit = Number.isFinite(rawMax) ? Math.floor(rawMax) : MAX_STREAMS;
        this.maxStreams = Math.max(1, Math.min(MAX_STREAMS, limit));
        this.seq = 0;
        this.streams = new Map();   // streamId → { visionSceneKey, visionOcrKey, visionAt }
    }

    /** One event from any source; → a scored moment or null. Quiet streams produce null. */
    push(streamId, event, opts = {}) {
        try {
            const { at = null } = opts && typeof opts === 'object' ? opts : {};
            const key = streamId == null ? '' : String(streamId);
            if (!key) return null;
            const cls = classifyEvent(event);
            if (!cls) return null;
            const ts = num(at) != null ? at : num(event.at) != null ? event.at
                : num(event.at_ms) != null ? event.at_ms : num(event.timestamp) != null ? event.timestamp
                : num(event.capturedAt) != null ? event.capturedAt : num(event.captured_at) != null ? event.captured_at : this.now();
            if (cls.source === 'vision') {
                const state = this.streams.get(key) || {};
                const prevAt = num(state.visionAt);
                // Capture order, not completion order: a delayed older frame must not rewind or replace the baseline,
                // even when its observation is below the threshold.
                if (prevAt != null && num(ts) != null && ts < prevAt) return null;
                const vk = visionKey(event, cls.kind);
                // Scene captions and OCR observations are separate streams of changes (the OCR adapter emits
                // kind: 'ocr'), so keep both fingerprints across interleaved events. Otherwise desk → OCR → desk
                // would treat the repeated desk caption as a new scene change.
                const slot = cls.kind === 'ocr' ? 'visionOcrKey' : 'visionSceneKey';
                const prevKey = state[slot];
                if (cls.score < this.threshold) {
                    // A below-threshold vision event still counts as seen so the same description is not re-scored later.
                    state[slot] = vk;
                    if (num(ts) != null) state.visionAt = ts;
                    this.streams.set(key, state);
                    this._trim();
                    return null;
                }
                // Vision reacts to changes, not repeated polls: an unchanged description is not a new moment unless the
                // producer explicitly marked this frame as a change (visualChange: true). It still advances the latest
                // observed capture time so a delayed older frame cannot slip in behind the duplicate.
                if (event.visualChange !== true && prevKey === vk) {
                    if (num(ts) != null) state.visionAt = ts;
                    return null;
                }
                state[slot] = vk;
                if (num(ts) != null) state.visionAt = ts;
                this.streams.set(key, state);
                this._trim();
            } else if (cls.score < this.threshold) {
                return null;
            }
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
            const tags = boundedTags(event.tags);
            if (tags.length) moment.tags = tags;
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
