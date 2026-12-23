'use strict';
/**
 * A picked AI moment is described by the frame captured near its second (plan card 69, AI-MEDIA-03), never by a scene
 * minutes away: within 90 s (the boundary counts), the earlier frame on a tie, frames with no description or no second
 * skipped, none near → none. The picker reads every capture for this, not the 45-frame sample it chooses from, and a
 * fallback candidate with no frame near it gives way to the next one. Inert fixtures, no database, no AI.
 *
 *   node test/moment-nearest-frame.test.js
 */
const assert = require('assert');
console.warn = () => {};
console.log = () => {};

const db = require('../server/db/database');
const ai = require('../server/ai/ai-analysis');
const lookups = require('../server/media-proxy/lookups');
const registry = require('../server/ai/moment-registry');
const history = require('../server/streaming/stream-history');
const moments = require('../server/ai/ai-moments-job');
const { nearestFrame, NEAR_FRAME_SEC } = moments._internals;

const f = (t, description = `scene at ${t}`) => ({ offset_seconds: t, description });

// ── The frame for one second ──────────────────────────────────────────
assert.strictEqual(NEAR_FRAME_SEC, 90);
assert.strictEqual(nearestFrame([f(100), f(220)], 100).offset_seconds, 100, 'a frame at the very second');
assert.strictEqual(nearestFrame([f(100), f(220)], 200).offset_seconds, 220, 'the nearer of two');
assert.strictEqual(nearestFrame([], 100), null, 'no frames: none');
assert.strictEqual(nearestFrame(undefined, 100), null);
assert.strictEqual(nearestFrame([f(600)], 3000), null, 'a scene 40 minutes away does not describe this moment');
assert.strictEqual(nearestFrame([f(100)], 190).offset_seconds, 100, '90 s away still counts');
assert.strictEqual(nearestFrame([f(100)], 190.5), null, 'past 90 s does not');
assert.strictEqual(nearestFrame([f(100)], 10).offset_seconds, 100, 'the boundary counts before the frame too');
assert.strictEqual(nearestFrame([f(100)], 9), null);
assert.strictEqual(nearestFrame([f(100), f(140)], 120).offset_seconds, 100, 'a tie goes to the earlier frame');
assert.strictEqual(nearestFrame([f(140), f(100)], 120).offset_seconds, 100, 'whatever order they come in');
assert.strictEqual(nearestFrame([f(100, ''), f(150)], 100).offset_seconds, 150, 'a frame with no description is skipped');
assert.strictEqual(nearestFrame([f(100, '   ')], 100), null);
assert.strictEqual(nearestFrame([f(null), f('x'), f(undefined)], 0), null, 'a frame with no second is not at 0');
assert.strictEqual(nearestFrame([f('130')], 100).offset_seconds, '130', 'a numeric string second is a second');
assert.strictEqual(nearestFrame([f(100)], NaN), null, 'no moment second: none');
assert.strictEqual(nearestFrame([f(100)], 150, 30), null, 'a caller may ask for a tighter window');
assert.strictEqual(nearestFrame([f(0, 'The opening frame')], 20).offset_seconds, 0, 'a genuine second 0 is a second');
assert.strictEqual(nearestFrame([f(''), f(false)], 0), null, 'an empty or false second is not 0 either');

// ── The verifier's notes carry the frame the description came from ───
const { linesNear } = moments._internals;
{
    const chosen = f(110, 'A red mug on the desk');
    const ctx = { frames: [chosen], said: [], heard: [] };
    assert.deepStrictEqual(linesNear(ctx, 200).timeline, [], 'the plain minute around 200 s has no note at 110 s');
    assert.deepStrictEqual(linesNear(ctx, 200, 60, chosen).timeline, [{ t: 110, text: 'A red mug on the desk' }], 'the chosen frame 90 s away is among them');
    const many = Array.from({ length: 40 }, (_, i) => f(170 + i, `note ${i}`));
    const lines = linesNear({ frames: [chosen, ...many] }, 200, 60, chosen).timeline;
    assert.strictEqual(lines.length, 30, 'still at most 30 notes');
    assert.strictEqual(lines[0].t, 110, 'the chosen one kept, in time order');
    assert.deepStrictEqual(linesNear({ frames: [f(null, 'A note with no second')] }, 0).timeline, [], 'a note with no second is not at 0');
}

// ── Legacy JSON wrappers are read before a frame is chosen ────────────
const { deJson, groundedTitle, seenInFrame, fallbackTitle } = moments._internals;
assert.strictEqual(deJson('{"description": "A red mug on the desk", "tags": ["mug"]}'), 'A red mug on the desk');
assert.strictEqual(deJson('{"description": ""}'), '', 'an empty wrapper says nothing');
assert.strictEqual(deJson('{"description": null, "tags": []}'), '', 'a null wrapper is not shown as raw JSON');
assert.strictEqual(deJson('{"description": 42}'), '', 'nor one that is not text');
assert.strictEqual(deJson('{"description": "A cut-off blob", "tags": ["a'), 'A cut-off blob', 'a cut-off blob still gives its text');
assert.strictEqual(deJson('{"description": nul'), '', 'a cut-off null one gives none');
assert.strictEqual(deJson('A plain note'), 'A plain note');
assert.strictEqual(nearestFrame([f(100, '{"description": ""}'), f(150, 'A real frame')], 100).offset_seconds, 150, 'an empty wrapper does not displace a real frame');
assert.strictEqual(nearestFrame([f(100, '{"description": null}'), f(150, 'A real frame')], 100).offset_seconds, 150, 'nor does a null one');
assert.strictEqual(nearestFrame([f(100, '{"description": null}')], 100), null, 'a null wrapper alone: no frame');
assert.deepStrictEqual(linesNear({ frames: [f(100, '{"description": null}'), f(110, '{"description": "A red mug"}')] }, 100).timeline,
    [{ t: 110, text: 'A red mug' }], 'the verifier sees the wrapped text, never the empty wrapper');

// ── A public title says what the frame shows ──────────────────────────
{
    const mug = 'A red mug sits on the desk beside the keyboard';
    const v = { title: 'Fixture stream' };
    assert.strictEqual(groundedTitle('Mug On The Desk', v, 105, mug), 'Mug On The Desk', 'a title the frame backs is kept');
    assert.strictEqual(groundedTitle('Red Mugs Beside Keyboards', v, 105, mug), 'Red Mugs Beside Keyboards', 'plurals count');
    assert.strictEqual(groundedTitle('Bicycle Race Finish', v, 105, mug), fallbackTitle(v, 105, mug), 'a title about another scene is not');
    assert.strictEqual(groundedTitle('Mug Before The Bicycle Race', v, 105, mug), fallbackTitle(v, 105, mug), 'every named thing must be in the frame');
    assert.strictEqual(groundedTitle('Epic Moment', v, 105, mug), fallbackTitle(v, 105, mug), 'a title that names nothing is not backed');
    assert.strictEqual(groundedTitle('Mug On The Desk', v, 105, ''), fallbackTitle(v, 105, ''), 'nothing seen backs nothing');
    // On a talk stream the frame is the same face all evening: what was said there backs a title as much as the picture does.
    const face = 'A man with headphones sits at a desk in front of a microphone, talking to the camera.', said = 'so my landlord calls and the rent is going up again, four hundred more';
    for (const t of ['He Explains Why Rent Went Up', 'Landlord Story Goes Wrong']) {
        assert.strictEqual(groundedTitle(t, v, 105, face, said), t, `said at that moment: "${t}" is kept`);
        assert.strictEqual(groundedTitle(t, v, 105, face, 'thanks for the follow'), fallbackTitle(v, 105, face), `not said there: "${t}" is not`);
    }
    assert.strictEqual(groundedTitle('Landlord Wins The Bicycle Race', v, 105, face, said), fallbackTitle(v, 105, face), 'one backed word does not carry the rest');
    assert.strictEqual(groundedTitle('He Finally Explains Why', v, 105, face, said), fallbackTitle(v, 105, face), 'a title that names nothing is not backed');
    assert.strictEqual(seenInFrame({ desc: face, tags: [], title: 'Landlord Story Goes Wrong' }, { description: face }, v, 105, said).title, 'Landlord Story Goes Wrong', 'and it stays after the frame was looked at');
    // The vision pass of the extracted frame: its description replaces the note's, and the title is grounded again.
    const race = 'A cyclist crosses the finish line of a bicycle race on a sunny road';
    const after = seenInFrame({ desc: mug, tags: ['mug'], title: 'Mug On The Desk' }, { description: race, tags: ['bike'] }, v, 105);
    assert.deepStrictEqual(after, { desc: race, tags: ['bike'], title: fallbackTitle(v, 105, race), sexual: false }, 'a title kept from the note does not headline another frame');
    assert.strictEqual(seenInFrame({ desc: race, tags: [], title: 'Bicycle Race Finish' }, { description: race }, v, 105).title, 'Bicycle Race Finish', 'one the frame backs stays');
    assert.deepStrictEqual(seenInFrame({ desc: mug, tags: ['mug'], title: 'Mug On The Desk' }, { description: 'too short' }, v, 105),
        { desc: mug, tags: ['mug'], title: 'Mug On The Desk', sexual: false }, 'no real vision description: nothing changes');
    assert.deepStrictEqual(seenInFrame({ desc: mug, tags: ['mug'], title: 'Mug On The Desk' }, null, v, 105),
        { desc: mug, tags: ['mug'], title: 'Mug On The Desk', sexual: false });
    // A title the frame does not back is regrounded, and with no caption-like first clause it is the stream's own
    // title: the vision pass passed the frame, but the paste would go out under that title, so it is not posted.
    const waved = seenInFrame({ desc: mug, tags: [], title: 'Mug On The Desk' }, { description: 'Streamer waving: a wide view of the room, the desk and a lamp' },
        { title: 'Porn reactions with chat' }, 105);
    assert.strictEqual(waved.title, 'Porn reactions with chat at 1:45');
    assert.strictEqual(waved.sexual, true, 'a regrounded title that says porn marks the frame as not to be posted');
}

// ── Through the picker (no AI: the objective signals) ─────────────────
db.getStreamTranscriptSegments = async () => [];
db.getTimeline = async () => [];
db.get = async () => null;   // no stream row (no chat spikes), no recorded part
let part = null;
history.partForVod = async () => part;
registry.usedOffsets = async () => [];
let frames = [];
db.getStreamMemories = async () => frames;
let clipTimes = [];
lookups.clipStartTimes = async () => clipTimes;
const aiService = require('../server/ai/ai-service');
let aiOn = false, answer = null, asked = null;
ai.isEnabled = async () => aiOn;
ai.bulkWithinBudget = async () => true;
aiService.structured = async (template, input) => { asked = input; return answer; };
const vod = { vod_id: 7, stream_id: 7, title: 'Fixture stream', duration: 7200 };

(async () => {
    // 61 captures 120 s apart: the 45-frame sample leaves out the one at 360 s, where a person clipped (365 s).
    frames = Array.from({ length: 61 }, (_, i) => f(i * 120, `Scene number ${i} on the board`));
    clipTimes = [365];
    const pick = await moments.findBestMoment(vod, { flavor: 'paste' });
    assert.ok(pick, 'a moment is picked');
    assert.strictEqual(pick.offset, 365);
    assert.strictEqual(pick.desc, 'Scene number 3 on the board', 'the frame at 360 s describes it, not the sampled one at 480 s');
    assert.ok(pick.lines.timeline.some((l) => l.t === 360), 'the verifier sees the frame at 360 s too');

    // Captures stop at 600 s; people clipped at 3000 s. That second has no frame near it, so the richest scene note is
    // the moment instead of the clip being described by a scene 40 minutes earlier.
    frames = [f(0, 'A short note'), f(300, 'A long and detailed note about the whiteboard drawing'), f(600, 'Another note')];
    clipTimes = [3000];
    const moved = await moments.findBestMoment(vod, { flavor: 'paste' });
    assert.ok(moved, 'the next candidate with a frame is used');
    assert.strictEqual(moved.offset, 300);
    assert.strictEqual(moved.desc, 'A long and detailed note about the whiteboard drawing');

    // A pick at 200 s described by the frame at 110 s (90 s away): the verifier is shown that frame.
    frames = [f(110, 'A red mug on the desk beside the keyboard')];
    clipTimes = [200];
    const far = await moments.findBestMoment(vod, { flavor: 'paste' });
    assert.strictEqual(far.offset, 200);
    assert.strictEqual(far.desc, 'A red mug on the desk beside the keyboard');
    assert.ok(far.lines.timeline.some((l) => l.t === 110 && /red mug/.test(l.text)), 'the frame the description came from reaches the verifier');

    // A reconnect part 350–375 s of the stream: the frame captured at 360 s (part-local 10 s) is left out of the
    // stream-wide 45-frame sample, but a pick at local 15 s is still described by it.
    frames = Array.from({ length: 61 }, (_, i) => f(i * 120, `Scene number ${i} on the board`));
    part = { at: 350, end: 375 };
    clipTimes = [15];
    const short = { ...vod, duration: 25 };
    const inPart = await moments.findBestMoment(short, { flavor: 'paste' });
    assert.ok(inPart, 'the short part has a moment');
    assert.strictEqual(inPart.offset, 15);
    assert.strictEqual(inPart.desc, 'Scene number 3 on the board', 'the part-local 10 s frame describes it');
    assert.ok(inPart.lines.timeline.some((l) => l.t === 10));

    // A frame with no second (NULL) is not at second 0 of a part that starts at 0; a genuine 0 is.
    part = { at: 0, end: 600 };
    clipTimes = [5];
    frames = [f(null, 'A note that has no second at all, long enough to rank'), f(300, 'Another scene')];
    const nulled = await moments.findBestMoment(vod, { flavor: 'paste' });
    assert.ok(nulled, 'the next candidate with a real frame is used');
    assert.notStrictEqual(nulled.desc, 'A note that has no second at all, long enough to rank', 'a NULL second does not describe second 5');
    assert.strictEqual(nulled.offset, 300);
    frames = [f(0, 'A genuine opening note at the zero second'), f(300, 'Another scene')];
    const zero = await moments.findBestMoment(vod, { flavor: 'paste' });
    assert.strictEqual(zero.offset, 5);
    assert.strictEqual(zero.desc, 'A genuine opening note at the zero second', 'a genuine 0 describes second 5');
    part = null;

    // Legacy wrappers with no description neither displace the real frame 55 s away nor are shown as raw JSON.
    clipTimes = [105];
    frames = [f(100, '{"description": null, "tags": []}'), f(160, 'A red mug sits on the desk beside the keyboard')];
    const unwrapped = await moments.findBestMoment(vod, { flavor: 'paste' });
    assert.ok(unwrapped, 'a moment is still picked');
    assert.strictEqual(unwrapped.offset, 105);
    assert.strictEqual(unwrapped.desc, 'A red mug sits on the desk beside the keyboard', 'the real frame, not the raw JSON');
    assert.ok(!unwrapped.lines.timeline.some((l) => /[{}]/.test(l.text)), 'no raw JSON reaches the verifier');
    frames = [f(100, '{"description": ""}'), f(160, 'A red mug sits on the desk beside the keyboard')];
    const emptied = await moments.findBestMoment(vod, { flavor: 'paste' });
    assert.ok(emptied, 'an empty wrapper does not turn the moment into an empty scene');
    assert.strictEqual(emptied.desc, 'A red mug sits on the desk beside the keyboard');
    frames = [f(100, '{"description": "A red mug sits on the desk", "tags": ["mug"]}')];
    assert.strictEqual((await moments.findBestMoment(vod, { flavor: 'paste' })).desc, 'A red mug sits on the desk', 'a filled wrapper gives its text');

    // Nor is it at 0 in what the AI picker is told.
    aiOn = true;
    answer = { abstain: true };
    frames = [f(null, 'A note that has no second at all'), f(0, 'A genuine opening note'), f(200, 'Another scene')];
    clipTimes = [];
    await moments.findBestMoment(vod, { flavor: 'clip' });
    assert.ok(asked && Array.isArray(asked.timeline), 'the picker was asked');
    assert.ok(!asked.timeline.some((x) => /no second/.test(x.text)), 'a NULL second is not sent as second 0');
    assert.ok(asked.timeline.some((x) => x.t === 0 && /genuine opening/.test(x.text)), 'a genuine 0 is sent');

    // The AI picks 105 s and calls it a bicycle; the frame captured at 100 s shows a mug: the mug describes it.
    frames = [f(100, 'A red mug sits on the desk beside the keyboard')];
    answer = { t: 105, title: 'Mug On The Desk', desc: 'A bicycle jumps over a wooden ramp' };
    const seen = await moments.findBestMoment(vod, { flavor: 'paste' });
    assert.strictEqual(seen.offset, 105);
    assert.strictEqual(seen.desc, 'A red mug sits on the desk beside the keyboard', 'what was captured, not the model\'s words');
    assert.ok(seen.lines.timeline.some((l) => l.t === 100));
    assert.strictEqual(seen.title, 'Mug On The Desk', 'a title the frame backs is kept');
    // The AI titles the mug frame "Bicycle Race Finish": that title is not what was captured either.
    answer = { t: 105, title: 'Bicycle Race Finish', desc: 'A bicycle race reaches the finish line' };
    const raced = await moments.findBestMoment(vod, { flavor: 'paste' });
    assert.strictEqual(raced.desc, 'A red mug sits on the desk beside the keyboard');
    assert.ok(!/bicycle|race/i.test(raced.title), `the public title says what the frame shows (got "${raced.title}")`);
    assert.strictEqual(raced.title, fallbackTitle(vod, 105, raced.desc));
    // A wrapper with no description near the AI's pick: the real frame describes and titles it.
    frames = [f(100, '{"description": null}'), f(160, 'A red mug sits on the desk beside the keyboard')];
    answer = { t: 105, title: 'Mug On The Desk', desc: 'A mug' };
    const aiUnwrapped = await moments.findBestMoment(vod, { flavor: 'paste' });
    assert.strictEqual(aiUnwrapped.desc, 'A red mug sits on the desk beside the keyboard');
    assert.ok(!asked.timeline.some((x) => /[{}]/.test(x.text)), 'the picker is not sent the empty wrapper');
    frames = [f(100, 'A red mug sits on the desk beside the keyboard')];
    // The AI picks 300 s, where nothing was captured: its description has nothing observed behind it, so the signals
    // pick (a paste: the frame at 100 s; a clip: nothing, no chat or sound there).
    answer = { t: 300, title: 'Bicycle Jump', desc: 'A bicycle jumps over a wooden ramp' };
    const unseen = await moments.findBestMoment(vod, { flavor: 'paste' });
    assert.strictEqual(unseen.offset, 100, 'the paste falls back to the captured frame');
    assert.strictEqual(unseen.desc, 'A red mug sits on the desk beside the keyboard');
    assert.strictEqual(await moments.findBestMoment(vod, { flavor: 'clip' }), null, 'no clip described by nothing captured');

    // A capture keeps the speech it heard as a " — heard: "…"" clause, raw speech-to-text for the AI's own context
    // (db.publicMemoryText). A moment's description and title are public (the clip's description, the paste's text):
    // the observation only, whichever picker chose the second.
    const heardNote = 'A red mug sits on the desk beside the keyboard — heard: "my sister said her new address is on Elm Street"';
    frames = [f(100, heardNote)];
    answer = { t: 105, title: 'Mug On The Desk', desc: 'A mug on a desk' };
    const aiHeard = await moments.findBestMoment(vod, { flavor: 'clip' });
    assert.ok(aiHeard, 'the AI pick is kept');
    assert.strictEqual(aiHeard.desc, 'A red mug sits on the desk beside the keyboard', 'an AI pick\'s public description has no heard clause');
    assert.strictEqual(aiHeard.title, 'Mug On The Desk');
    answer = { t: 105, title: 'Elm Street Address', desc: 'A mug on a desk' };
    const aiHeardTitle = await moments.findBestMoment(vod, { flavor: 'clip' });
    assert.ok(!/elm|address/i.test(aiHeardTitle.title), `the heard clause does not back a public title (got "${aiHeardTitle.title}")`);
    aiOn = false;
    clipTimes = [105];
    const signalHeard = await moments.findBestMoment(vod, { flavor: 'paste' });
    assert.strictEqual(signalHeard.desc, 'A red mug sits on the desk beside the keyboard', 'nor a signal pick\'s');
    frames = [f(100, 'A red mug sits on the desk beside the keyboard — heard: "hello there friends"')];
    const heardTitle = await moments.findBestMoment(vod, { flavor: 'paste' });
    assert.ok(!/heard|hello/i.test(heardTitle.title), `a title made from the note leaves the heard clause out (got "${heardTitle.title}")`);
    frames = [f(100, 'Black screen — heard: "brb grabbing a drink everyone"')];
    assert.strictEqual(await moments.findBestMoment(vod, { flavor: 'paste' }), null, 'an empty scene with speech over it is still empty');
    frames = [f(100, 'A red mug on the desk — heard: "this is basically porn"')];
    assert.strictEqual(await moments.findBestMoment(vod, { flavor: 'paste' }), null, 'the explicit check still reads the whole note');

    // The title a moment is posted under is checked too. A title the frame does not back falls back to a caption of the
    // note, and a note too short for one gives the stream's own title: a stream called "Porn reactions with chat" would
    // have its moment on the home titled so. The model's title alone was checked; the one posted was not.
    const pornTitled = { ...vod, title: 'Porn reactions with chat' };
    frames = [f(100, 'Streamer laughing.')];
    aiOn = true;
    answer = { t: 105, title: 'Funny Reaction Face', desc: 'The streamer laughs at the screen' };
    assert.strictEqual(await moments.findBestMoment(pornTitled, { flavor: 'paste' }), null, 'no AI pick posted under a title that says porn');
    answer = { t: 105, title: 'Streamer Laughing', desc: 'The streamer laughs' };
    assert.strictEqual((await moments.findBestMoment(pornTitled, { flavor: 'paste' })).title, 'Streamer Laughing', 'one whose own title the frame backs still is');
    aiOn = false;
    assert.strictEqual(await moments.findBestMoment(pornTitled, { flavor: 'paste' }), null, 'nor a signal pick');
    assert.strictEqual((await moments.findBestMoment(vod, { flavor: 'paste' })).title, 'Fixture stream at 1:45', 'an ordinary stream title still is one');

    process.stdout.write('moment-nearest-frame: ok\n');
    process.exit(0);
})().catch((e) => { process.stderr.write(`${e && e.stack || e}\n`); process.exit(1); });
