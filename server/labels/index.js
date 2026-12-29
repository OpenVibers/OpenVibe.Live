'use strict';
/**
 * Content labels (L1, labels and choices, 2026-10-31; Contracts 0.257.0 common.content-labels@1).
 *
 * The one label list, the shape a stream stores and returns, the creator's write, and what the AI notices.
 * A label is never a ban: it never hides content from the person who posted it; it is each viewer's choice to show,
 * blur or hide. Since 2026-11-13 the AI infers a live session's labels (the owner: "use AI to infer labels … don't
 * make that customizable"): what it notices is applied to the session; the streamer sets 18+ by hand and may remove a
 * wrong label. `suggested` remains in the shape for old rows and for clips.
 */
const LABELS = Object.freeze(['nudity', 'language', 'graphic', '18+', 'flashing', 'spoilers']);
const SHAPE = Object.freeze({ labels: Object.freeze([]), suggested: Object.freeze([]) });

const isLabel = (x) => typeof x === 'string' && LABELS.includes(x);

/** A clean label list from a creator's request, or null when it is not a list of known labels. */
function parseLabels(value) {
    if (!Array.isArray(value)) return null;
    const out = [];
    for (const label of value) {
        if (!isLabel(label)) return null;
        if (!out.includes(label)) out.push(label);
    }
    return out;
}

/** The contract's shape from a jsonb column, a JSON string, or nothing: always two arrays of known labels. */
function labelsOf(row) {
    let raw = row && typeof row === 'object' && 'content_labels' in row ? row.content_labels : row;
    if (typeof raw === 'string') { try { raw = JSON.parse(raw); } catch { raw = null; } }
    const pick = (v) => [...new Set((Array.isArray(v) ? v : []).filter(isLabel))];
    return { labels: pick(raw && raw.labels), suggested: pick(raw && raw.suggested) };
}

/** The shape to store: `labels` are in force, `suggested` is still a suggestion. */
const shape = (labels, suggested = []) => ({ labels: [...new Set((labels || []).filter(isLabel))], suggested: [...new Set((suggested || []).filter(isLabel))] });

/** Apply a creator's labels and drop the ones they just confirmed from the suggestions. */
function confirmed(current, labels) {
    const now = labelsOf(current);
    return { labels: [...labels], suggested: now.suggested.filter((l) => !labels.includes(l)) };
}

// What the AI sees in the frame notes and hears in the transcript. Narrow on purpose: a label is a suggestion for
// the creator, not a verdict, and it never touches the content itself.
//
// Nudity and 18+ come from the PICTURE alone (the owner, 2026-12-28: "I think this got falsely marked as nudity"). A word that
// was said is not on the screen, and the speech is only what a machine heard: "What up, dude?" came back as "What up nude?" and
// put a GTA stream behind the age question. Of the seven sessions that ever got the label, five had it from one spoken word and
// one from the logo of a show called Naked Science.
const BODY = /\b(?:nude|naked|nudity|topless|undressed|bare\s+(?:breasts?|bottom))\b/i;
const SEX = /\b(?:explicit(?:ly)?\s+(?:adult|sexual)|sexual\s+(?:acts?|content|activity|material)|porn(?:o|ography|ographic)?|erotic\w*|genitals?|masturbat\w*|intercourse)\b/i;
// The word without a body: names, sayings, colours. A colour is "nude" before a colour word ("Nude Beige", "nude pink") or
// "nude" named on a swatch, a paint or a make-up ("a paint swatch labelled Nude", "lipstick in nude"); body paint is a body.
const NUDE_COLOUR = '(?:beige|pinks?|roses?|blush|peach|tan|browns?|sand|taupe|cream|ivory|mocha|caramel|coral|mauve|honey|buff|champagne|neutral|gloss|matte|satin)';
const NUDE_NAMED_ON = '(?:swatch(?:es)?|(?<!body\\s)paints?|colou?rs?|shades?|hues?|lipsticks?|lip\\s*gloss|nail\\s+polish|polish|foundation|eyeshadows?|palettes?)';
// "a nude brown woman" is a body: the colour word must not go on to a person.
const PERSON = '(?:wom[ae]n|m[ae]n|persons?|people|bod(?:y|ies)|skin|girls?|boys?|guys?|lad(?:y|ies)|figures?|streamers?|dancers?|models?)';
const NO_BODY = new RegExp([
    '\\bnaked\\s+(?:science|eye|and\\s+afraid|attraction|juice|gun|wines?|mole[\\s-]rats?|flames?|bulbs?|wires?|truth)\\b',
    '\\bnude\\s+(?:colou?r(?:ed|s)?|lipsticks?|tone[ds]?|tones|shade[ds]?|shades|palettes?|heels|make-?up)\\b',
    `\\bnude[\\s-]+${NUDE_COLOUR}(?![\\w-])(?!\\s+(?:[\\w-]+\\s+)?${PERSON}\\b)`,
    `\\b${NUDE_NAMED_ON}(?:\\s*:\\s*|\\s+(?:labell?ed|named|called|marked|reads?|reading|in)\\s+)["“'‘]?nude\\b(?!\\s+(?:[\\w-]+\\s+)?${PERSON}\\b)`,
].join('|'), 'gi');
// "no nudity", "nothing explicit or naked": the note says that it is not there.
const DENIED = /\b(?:no|not|without|never|nothing|none|isn['’]t|aren['’]t|free\s+of|lacks?)\b[^.;:]{0,40}$/i;
// A made-up body (a game's character, a statue, a drawing) is nudity to whoever asked not to see it, and no reason to ask for an age.
const MADE_UP = '(?:npcs?|characters?|avatars?|player\\s+models?|statues?|sculptures?|paintings?|drawings?|cartoons?|figures?|figurines?|dolls?|mannequins?|models?\\s+in\\s+(?:the\\s+)?game)';
const MADE_UP_BODY = new RegExp(`(?:naked|nude|topless|undressed)\\s+(?:[\\w-]+\\s+){0,3}${MADE_UP}\\b|\\b${MADE_UP}\\s+(?:[\\w-]+\\s+){0,4}(?:naked|nude|topless|undressed)\\b`, 'i');

/** The picture's part of a note: a stored one goes on with what was heard ("... — heard: ..."). */
const pictureOf = (description) => String(description || '').split(/\s*[—–-]\s*heard:/i)[0];
/** What a picture's note says of bodies: { nudity, adult } (adult = 18+ goes with it). */
function bodiesIn(scene) {
    const out = { nudity: false, adult: false };
    for (const sentence of scene.replace(NO_BODY, ' ').split(/(?<=[.!?;])\s+/)) {
        for (const [re, sex] of [[BODY, false], [SEX, true]]) {
            const m = re.exec(sentence);
            if (!m || DENIED.test(sentence.slice(0, m.index))) continue;
            out.nudity = true;
            if (sex || !MADE_UP_BODY.test(sentence)) out.adult = true;
        }
    }
    return out;
}
const GRAPHIC = /\b(?:blood(?:y|ied)?|gore|gory|graphic\s+(?:violence|injury)|severe\s+injur\w*|dead\s+body|corpse|mutilat\w*|dismember\w*)\b/i;
const FLASHING = /\b(?:strobe[sd]?|strobing|flashing\s+lights?|seizure\s+warning|epilep\w*)\b/i;
const LANGUAGE = /\b(?:fuck\w*|shit(?:ty|s|ting)?|bitch\w*|cunts?|assholes?|bastards?|dick(?:s|head)?|puss(?:y|ies)|cock(?:s|sucker)?)\b/i;

/**
 * What the AI suggests from one frame's notes and the transcript it heard: nudity from the scene only (and 18+ with it,
 * unless the body is a game's or a statue's), graphic violence and flashing lights from the scene, strong language from
 * what was said. Spoilers cannot be guessed from a frame, so they are never suggested. Order follows the label list.
 */
function suggestFrom({ description, transcript } = {}) {
    const scene = pictureOf(description);
    const heard = String(transcript || '');
    const found = new Set();
    const bodies = bodiesIn(scene);
    if (bodies.nudity) found.add('nudity');
    if (bodies.adult) found.add('18+');
    if (LANGUAGE.test(heard)) found.add('language');
    if (GRAPHIC.test(scene)) found.add('graphic');
    if (FLASHING.test(scene)) found.add('flashing');
    return LABELS.filter((l) => found.has(l));
}

module.exports = { LABELS, SHAPE, isLabel, parseLabels, labelsOf, shape, confirmed, suggestFrom };
