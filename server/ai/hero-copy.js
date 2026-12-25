'use strict';
/**
 * What the home hero's AI copy may say ("Live streaming for {audience}" and the quips under it). The slogan job
 * (server/ai/slogan-job.js) writes it from real chat and streams, so it names real people, and it is the first line
 * every visitor reads. Checked when a batch is stored and again when the hero serves one, so a rule added later
 * also cleans a batch stored before it.
 *
 *   publicOk(text)  false when the text breaks any rule below
 */

// The owner's rule: no "free"/"$0" copy anywhere.
const NO_FREE = /\b(free|no[- ]cost)\b|\$\s?0\b/i;
// Describing people and nudity are fine (owner, 2026-10-31). The front page never puts a child and bare skin in one
// line.
const MINOR = /\b(teen(age)?|kids?|child(ren)?|boys?|girls?)\b/i;
const SKIN = /\b(shirtless|topless|bare-?chested|cleavage|bikini|underwear|naked|nude|nudity|undress\w*)\b/i;
const MINOR_SKIN = { test: (s) => MINOR.test(s) && SKIN.test(s) };
// No profanity, toilet jokes or porn on the front page, whatever chat joked about. Bodies are fine (owner, 2026-10-31).
const CRUDE = /\b(cum|horny|porn\w*|nsfw|fuck\w*|shit\w*|piss\w*|bitch\w*|cunt|wank\w*|poop\w*|fart\w*|turds?|ass(hole)?s?|butthole)\b/i;
// A keyboard mash taken for a name ("qeqweqwe watchers").
const MASH = /(qwe|ewq|asdf|sdfg|zxcv|qeqw)/i;
// A test account taken for an audience ("Live streaming for testing_testers crew testing", 2026-11-07): a name that
// starts or ends a snake_case part with "test", or "test"/"tester"/"testing" followed by digits. "contest_king",
// "Tesla" and the word "testing" on its own are not test accounts.
const TEST_ACCOUNT = /\btest\w*_\w+|\b\w+_test\w*|\btest(er|ing)?\d+\b/i;

// A probe account (the QA tooling signs up as ovprobe_…, and is_test marks it) taken for a name ("ovprobe_merge_keep QR
// codes: scan or forever wonder" under the headline, 2026-12-16, UI note #1266).
const PROBE_ACCOUNT = /\b\w*probe_\w+/i;

// A handle with an explicit word inside it, taken for an audience (UI note #1152, the tablet sweep 12-14: the headline
// named a creator whose handle was a sexual phrase, as the site's own words). Handles run words together, so CRUDE's word
// edges miss them: a handle is split at its capitals, underscores and digits and each part is checked, and a few words
// that are never innocent inside a longer one are looked for anywhere. The creator's handle is untouched elsewhere.
// Sexual terms only: bodies and nudity stay fine (the owner, 10-31), so nude, naked, shirtless and the like are not here.
const EXPLICIT_PART = /^(dick|dicks|cock|cocks|cum|sex|anal|tits|titty|penis|vagina|boobs|bussy|slut|sluts|horny|wank|cunt)$/i;
// Never innocent inside a longer word (Scunthorpe, swank, thorny and Slutsky are why the rest are whole parts only).
const EXPLICIT_ANYWHERE = /(pussy|porn|nsfw|dildo|jizz|whore|milf|hentai|onlyfans|titties|fuck|blowjob|handjob|deepthroat|creampie|bukkake|gangbang|threesome|xxx|orgasm)/i;
const HANDLE_EXPLICIT = {
    test(s) {
        return String(s).split(/[^A-Za-z0-9_]+/).filter(Boolean).some((tok) => {
            if (EXPLICIT_ANYWHERE.test(tok)) return true;
            return tok.split(/_+|\d+|(?<=[a-z])(?=[A-Z])/).filter(Boolean).some((part) => EXPLICIT_PART.test(part));
        });
    },
};

const RULES = [NO_FREE, MINOR_SKIN, CRUDE, MASH, TEST_ACCOUNT, PROBE_ACCOUNT, HANDLE_EXPLICIT];

function publicOk(text) {
    const s = String(text == null ? '' : text);
    return !RULES.some((re) => re.test(s));
}

const activityContract = require('../../public/js/home-hero-copy');
const cleanActivities = (input) => activityContract.cleanActivities(input, publicOk);

module.exports = { publicOk, cleanActivities, NO_FREE, MINOR_SKIN, CRUDE, MASH, TEST_ACCOUNT, PROBE_ACCOUNT, HANDLE_EXPLICIT };
