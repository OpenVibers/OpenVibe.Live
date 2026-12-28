'use strict';
/**
 * The owner's chat shots, 12-15:
 * - a saved broadcast: "add thumbnails to these and other info maybe", "the design/styling of these is messed up …
 *   could be sized better and maybe full width even which would allow a bit bigger thumbnail" (the Watch button sat
 *   over the time, and the name shrank to nothing): a picture card, the length and a play mark on the picture;
 * - the stream tag before a line: "make it cut off … on hover or tap it has a scroll anim/effect to reveal the full
 *   title"; "improve timestamp dropping '0' prefix";
 * - the deploy card: "a brief description … which updates as more of them combine together and it leverages free ai
 *   usage or extremely cheap methods only", "rename 'Reload to update' to just Reload and make it a nice icon button".
 * Seen at 1280 on a local server (live-phone-harness/chatshot.js): cards 86 px with their picture (they were squeezed to
 * 36 px by the flex list), the tag "📦🧑‍🔧💨 Unbo…", "2:20 PM", the update card's time under its title and Reload beside.
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..');
const chat = fs.readFileSync(path.join(root, 'public/js/chat.js'), 'utf8');
const css = fs.readFileSync(path.join(root, 'public/css/style.css'), 'utf8');

(async () => {
    // ── The deploy line: once per set of commits, the cheapest model, capped, plain without it ──
    const { createDeploySummary, plain, AI_PER_HOUR } = require('../server/chat/deploy-summary');
    const log = [
        ['a'.repeat(40), 'Channel pages draw before chat runs (#1352)'],
        ['b'.repeat(40), "A viewer's picture: a keyframe the moment the viewer's connection is up (#1353)"],
        ['c'.repeat(40), 'README: the event list (#1354)'],
        ['d'.repeat(40), 'Go live: no title box while Auto title is on'],
    ].map(([h, s]) => `${h}\x1f${s}`).join('\n');
    let runs = 0, t = 1_800_000_000_000;
    const llm = { complete: async (o) => { runs++; assert.strictEqual(o.role, 'summary'); assert.ok(o.maxTokens <= 100); assert.ok(!/README/.test(o.user) && !/#1352/.test(o.user), 'docs-only commits and PR numbers left out'); return { text: '"Channels open faster and live pictures start sooner."\n' }; } };
    const d = createDeploySummary({ llm, gitRun: async () => log, now: () => t, filter: undefined });
    assert.strictEqual(await d.summary(['aaaaaaaaaaaa', 'bbbbbbbbbbbb']), 'Channels open faster and live pictures start sooner.', 'one clean line');
    assert.strictEqual(await d.summary(['bbbbbbbbbbbb', 'aaaaaaaaaaaa']), 'Channels open faster and live pictures start sooner.', 'the same set in another order: the same line');
    assert.strictEqual(runs, 1, 'once per set of commits');
    assert.strictEqual(await d.summary(['eeeeeee']), '', 'a commit that is not recent on HEAD: nothing');
    assert.strictEqual(await d.summary(['$(rm)', '../x']), '', 'only hex hashes are read');
    const down = createDeploySummary({ llm: { complete: async () => null }, gitRun: async () => log, now: () => t, filter: undefined });
    assert.ok(/^Channel pages draw before chat runs; A viewer's picture, and 1 more\.$|^Channel pages draw before chat runs; .+/.test(await down.summary(['aaaaaaa', 'bbbbbbb', 'ddddddd'])), 'without AI: the subjects make the line');
    let n = 0;
    const capped = createDeploySummary({ llm: { complete: async () => { n++; return { text: 'A fine line for the run.' }; } }, gitRun: async () => log, now: () => t, filter: undefined });
    for (let i = 0; i < AI_PER_HOUR + 5; i++) await capped.summary([`aaaaaa${String(i).padStart(2, '0').replace(/\d/g, (x) => 'abcdef0123'[x])}`.slice(0, 7), 'bbbbbbb', 'ddddddd'].slice(i % 2 ? 0 : 1));
    assert.ok(n <= AI_PER_HOUR, `at most ${AI_PER_HOUR} model runs an hour (${n})`);
    assert.strictEqual(plain([]), '');

    // ── A new announcement carries the recording's picture (Media's own address only) ──
    const { createVodNotify } = require('../server/media-proxy/vod-notify');
    const sent = [];
    const vn = createVodNotify({ db: { getStreamById: async () => ({ id: 5, user_id: 1, title: 'T', is_live: 0 }), getUserById: async () => ({ username: 'alex' }), isStreamUnlisted: async () => false },
        recordingOf: async (id) => ({ id: Number(id), status: 'ready', visibility: 'public', is_public: true, is_recording: false, duration_seconds: 600 }),
        partCountOf: async () => 1,
        deliver: async (b) => { sent.push(b); return 1; }, now: () => t, log: { warn() {} } });
    await vn.announce({ id: 77, stream_id: 5, visibility: 'public', duration_seconds: 600, thumbnail_url: 'https://openvibe.media/t/vod-77-1.jpg' });
    assert.strictEqual(sent[0].metadata.thumbnail_url, 'https://openvibe.media/t/vod-77-1.jpg', 'the picture goes with the line');
    sent.length = 0;
    await vn.announce({ id: 78, stream_id: 5, visibility: 'public', duration_seconds: 600, thumbnail_url: 'https://evil.example/x.jpg' });
    assert.ok(!('thumbnail_url' in sent[0].metadata), 'never another address');

    // ── The saved broadcast as a picture card ──
    assert.ok(/function _renderVodCard\(ev, container, opts = \{\}\)/.test(chat), 'the picture card');
    assert.ok(/thumbnail_url[^\n]*openvibe\\\.media\\\/t\\\//.test(chat), 'its picture comes with the line when Live sent one');
    assert.ok(/fetch\(`\/api\/vods\/\$\{vodId\}`/.test(chat) && /IntersectionObserver/.test(chat), 'else asked for once, when the card comes into view');
    assert.ok(/\.chat-ev--pic\{[^}]*flex-shrink:0;min-height:0\}/.test(chat), 'never squeezed by the flex list (it was 36 px tall)');
    assert.ok(/\.chat-ev--pic \.chat-ev-line b\{flex:none/.test(chat), "the name never shrinks to nothing");
    assert.ok(/\.chat-ev--pic \.chat-ev-title::after\{content:'';position:absolute;inset:0/.test(chat), 'the whole card opens it');

    // ── Times without a leading zero; the stream tag cut off and read out ──
    assert.ok(!/hour: '2-digit'/.test(chat), 'no two-digit hour anywhere in chat');
    assert.ok(/\.chat-stream-badge \{[^}]*max-width: 9em; overflow: hidden; white-space: nowrap; text-overflow: ellipsis;/.test(css), 'the stream tag ends in an ellipsis');
    assert.ok(/<span class="csb-t">\$\{label\}<\/span><\/span>/.test(chat), 'its words can move inside it');
    assert.ok(/function _chatStreamBadgeRead\(b\)/.test(chat) && /@keyframes csbRead/.test(css), 'hover or a first tap reads it out');
    assert.ok(/html\[data-ov-motion="off"\] \.chat-stream-badge\.is-reading \{ max-width: none; white-space: normal; \}/.test(css), 'motion off: it opens instead');

    // ── The deploy card: Reload, an icon button; a line saying what the run brings ──
    assert.ok(!/>Reload to update</.test(chat), 'no "Reload to update" button');
    assert.ok(chat.includes("_chatActionBtn('chat-deploy-reload','fa-rotate-right','Reload')") && chat.includes("reload.append(make('span','','Reload'))"), 'Reload with its icon, built as DOM');
    assert.ok(/function _deploySummary\(el, commits\)/.test(chat) && /\/api\/updates\/summary\?c=/.test(chat), 'the card asks for its line');
    const index = fs.readFileSync(path.join(root, 'server/index.js'), 'utf8');
    assert.ok(/app\.use\('\/api\/updates', require\('\.\/chat\/deploy-summary'\)\.router\);/.test(index), 'the line is served');

    console.log('chat-cards-compact: picture cards for saved broadcasts, short stream tags read out on hover/tap, times without 0, Reload + a line on deploy cards');
})().catch((e) => { console.error(e); process.exit(1); });
