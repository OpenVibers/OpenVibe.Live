'use strict';
// Library bumps are not news (the owner, 12-24: "openvibe-sdk v0.243.0 (was v0.242.0)" was the newest change on the home
// page and Global chat announced it with a rocket). A commit titled only "<package> vX (was vY)", or that the pin bot
// wrote, is left out of the home "Recent Changes" list and out of the release event; a release of only bumps emits no
// event. Every other commit stays on live.release.deployed as Git has it (other services read it); only the card a room
// sees leaves workshop commits off, by title and, through GET /api/updates/held, by files. Each is run against the real
// code: the home loader with a stubbed changelog feed, the deploy notice over a git repository of its own and a stubbed
// Events server, the held lookup over that same repository.

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const vm = require('vm');
const { execFileSync } = require('child_process');

const BUMP = 'openvibe-sdk v0.243.0 (was v0.242.0) (#1877)';
const BOT_BODY = 'Opened by scripts/pin-bump.js in OpenVibers/OpenVibe.Shared after the v0.243.0 release.';
// pin-bump.js names a pin that was a commit as "(was commit <sha>)": only its message says the bot wrote it.
const BOT_ONLY = 'openvibe-shared v4.501.0 (was commit 0123456789abcdef0123456789abcdef01234567) (#1878)';
const REAL = 'Home: Recent Changes leaves out library bumps (#1880)';
// Real changes that look like bumps (both are on main): a title that goes on past the bump (#387), and a squash whose
// message quotes a pin bot commit it took in (#741). Neither may be left out.
const PAST_BUMP = "openvibe-shared v4.15.0 (was v4.14.0), and a channel's footer is compact only while it is live (#387)";
const TOOK_IN = 'Signed-in pages stop throwing: openvibe-shared v4.172.0 (from 4.168) and a guard (#741)';
const TOOK_IN_BODY = `* openvibe-shared v4.172.0 (was v4.168.0)\n\n${BOT_BODY}\n\n* Signed-in pages: a guard`;

// ── 1. The home list (public/js/app-home.js loadHomeChangelog) ──────────────
async function homeList(entries, { ok = true } = {}) {
    const src = fs.readFileSync(path.join(__dirname, '..', 'public/js/app-home.js'), 'utf8');
    const fn = /async function loadHomeChangelog\(\) \{[\s\S]*?\n\}\n/.exec(src);
    assert.ok(fn, 'loadHomeChangelog found');
    const rule = /^const HOME_BUMP_TITLE = [^\n]+\n/m.exec(src);   // checked against the chat line's rule at the end
    const container = { innerHTML: '', textContent: '', classList: { add() {} } };
    let drawn = null, asked = null;
    const real = require('openvibe-shared/shipped');
    const shipped = { API: real.API, isHousekeeping: real.isHousekeeping, scan() {}, appendDays(box, list) { drawn = list; } };
    const json = typeof entries === 'function' ? entries : async () => ({ entries });
    const ctx = {
        document: { getElementById: (id) => (id === 'home-changelog' ? container : null) },
        loadShipped: async () => shipped,
        fetch: async (url) => { asked = url; return { ok, status: ok ? 200 : 503, json }; },
    };
    vm.createContext(ctx);
    // Where the list is, is open here: the real helper, which answers at once without home-fold.js.
    const opened = /function _homeOpened\([^\n]*\n/.exec(src);
    assert.ok(opened, 'app-home.js has _homeOpened');
    vm.runInContext(`${rule ? rule[0] : ''}${opened[0]}${fn[0]};globalThis.run = loadHomeChangelog;globalThis.rule = typeof HOME_BUMP_TITLE === 'undefined' ? null : HOME_BUMP_TITLE;`, ctx);
    await ctx.run();
    return { drawn, html: container.innerHTML, asked, rule: ctx.rule };
}
const entry = (subject, i, extra) => ({ service: 'live', subject, sha: String(i).padStart(7, '0'), deployed_at: new Date(Date.UTC(2026, 11, 24, 12, 0, 60 - i)).toISOString(), ...extra });

(async () => {
    // Only bumps: nothing to list (the bot's "(was commit <sha>)" title too, which the shared rule misses).
    let r = await homeList([entry(BUMP, 1), entry('openvibe-contracts v0.494.0 (was v0.493.0) (#1875)', 2), entry('Internal tidy', 3, { kind: 'internal' }), entry(BOT_ONLY, 4)]);
    assert.strictEqual(r.drawn, null, 'a release of only bumps lists nothing');
    assert.match(r.html, /No recent changes/);
    // A bump and a real change: the real one alone.
    r = await homeList([entry(BUMP, 1), entry(REAL, 2)]);
    assert.deepStrictEqual(r.drawn.map((e) => e.subject), [REAL], 'the bump is left out, the real change stays');
    // One real change.
    r = await homeList([entry(REAL, 1)]);
    assert.deepStrictEqual(r.drawn.map((e) => e.subject), [REAL]);
    // Real changes that start like a bump stay on the list.
    r = await homeList([entry(PAST_BUMP, 1), entry(TOOK_IN, 2), entry(BUMP, 3)]);
    assert.deepStrictEqual(r.drawn.map((e) => e.subject), [PAST_BUMP, TOOK_IN], 'a title that goes on past the bump is a real change');
    const homeRule = r.rule;
    // Bumps do not shorten the list: it asks for more and still shows fifteen real changes.
    const many = [];
    for (let i = 0; i < 30; i++) many.push(entry(i % 2 ? `Change ${i} (#${i})` : `openvibe-shared v4.${i + 1}.0 (was v4.${i}.0) (#${i})`, i));
    r = await homeList(many);
    assert.match(r.asked, /[?&]limit=40\b/);
    assert.strictEqual(r.drawn.length, 15);
    assert.ok(r.drawn.every((e) => /^Change /.test(e.subject)));
    // A failed read says the list is not available, never "No recent changes".
    r = await homeList([entry(REAL, 1)], { ok: false });
    assert.strictEqual(r.drawn, null);
    assert.match(r.html, /not available/);
    // A 200 that is not JSON (a proxy's page) is not available either.
    r = await homeList(async () => { throw new SyntaxError('Unexpected token <'); });
    assert.strictEqual(r.drawn, null);
    assert.match(r.html, /not available/);

    // The deploy card's one-line summary (server/chat/deploy-summary.js): a card Chat stored before this change may still
    // list a bump; its summary is written from the real changes only.
    const stubLog = async () => [`${'a'.repeat(40)}\x1f${BUMP}`, `${'b'.repeat(40)}\x1f${REAL}`, `${'c'.repeat(40)}\x1f${PAST_BUMP}`, `${'d'.repeat(40)}\x1f${BOT_ONLY}`].join('\n');
    assert.deepStrictEqual(await require('../server/chat/deploy-summary').subjectsOf(['aaaaaaa', 'bbbbbbb', 'ccccccc', 'ddddddd'], { gitRun: stubLog }),
        ['Home: Recent Changes leaves out library bumps', "Openvibe-shared v4.15.0 (was v4.14.0), and a channel's footer is compact only while it is live"], 'the summary leaves the bumps out, not the real changes');

    const fileOnly = 'A fixture looks different (#199)';
    const titleWithPaths = async args => args.includes('--name-only')
        ? `\x1e${'a'.repeat(40)}\ntest/fixture.js\n\x1e${'b'.repeat(40)}\npublic/js/card.js\n`
        : `${'a'.repeat(40)}\x1f${fileOnly}\n${'b'.repeat(40)}\x1f${REAL}`;
    assert.deepStrictEqual(await require('../server/chat/deploy-summary').subjectsOf(['aaaaaaa', 'bbbbbbb'], { gitRun: titleWithPaths }),
        ['Home: Recent Changes leaves out library bumps'], 'available file list also filters summary subjects');

    // ── 2. The chat deploy line (server/chat/deploy-notice.js → live.release.deployed) ──
    const published = [];
    const stub = http.createServer((req, res) => {
        let body = '';
        req.on('data', (c) => { body += c; });
        req.on('end', () => {
            res.setHeader('Content-Type', 'application/json');
            if (req.url === '/oauth/token') return res.end(JSON.stringify({ access_token: 'tok', token_type: 'Bearer', expires_in: 300 }));
            if (req.url === '/api/v1/events' && req.method === 'POST') {
                const parsed = JSON.parse(body);
                const list = parsed.events || [parsed];
                const results = list.map((e) => { published.push(e); return { event_id: e.event_id, seq: published.length, duplicate: false }; });
                return res.end(JSON.stringify(parsed.events ? { results } : results[0]));
            }
            res.statusCode = 404; res.end('{}');
        });
    });
    await new Promise((ok) => stub.listen(0, '127.0.0.1', ok));
    const base = `http://127.0.0.1:${stub.address().port}`;
    process.env.OV_NETWORK_INTERNAL_URL = base;

    const db = require('../server/db/database');
    await db.initDb();
    const dn = require('../server/chat/deploy-notice');
    const releaseEvents = require('../server/events/release-events');
    const streamEvents = require('../server/events/stream-events');
    const quiet = { log() {}, warn() {} };
    const rows = async () => (await db.getDb().prepare('SELECT envelope FROM event_outbox ORDER BY id').all())
        .map((x) => (typeof x.envelope === 'string' ? JSON.parse(x.envelope) : x.envelope)).filter((e) => e.event_type === releaseEvents.EVENT_TYPE);
    assert.ok(streamEvents.init({ eventsUrl: base, clientSecret: 's3cret', intervalMs: 50 }), 'outbox on');

    const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-news-'));
    const git = (...a) => execFileSync('git', ['-c', 'user.name=OpenVibe.Network', '-c', 'user.email=bot@example.invalid', ...a], { cwd: repo, encoding: 'utf8' }).trim();
    const commit = (subject, body) => { git('commit', '-q', '--allow-empty', '-m', subject, ...(body ? ['-m', body] : [])); return git('rev-parse', 'HEAD'); };
    git('init', '-q');
    await db.setSetting(dn.SETTING, commit('Start (#1)'));
    const before = (await rows()).length;

    // Release of only bumps: no line at all, and it counts as announced (never told by a later deploy).
    commit(BUMP, BOT_BODY);
    let head = commit(BOT_ONLY, BOT_BODY);
    r = await dn.announce({ db, log: quiet, dir: repo });
    assert.strictEqual(r.announced, 0, 'only bumps: nothing announced');
    assert.strictEqual(r.skipped, 2);
    assert.strictEqual((await rows()).length, before, 'only bumps: no event, so Chat saves no card');
    assert.strictEqual(await db.getSetting(dn.SETTING), head, 'only bumps: recorded as announced');

    // A bump and a real change: the line names the real one only (the bump is the head).
    const real = commit(REAL);
    head = commit('openvibe-contracts v0.495.0 (was v0.494.0) (#1881)', BOT_BODY);
    r = await dn.announce({ db, log: quiet, dir: repo });
    assert.strictEqual(r.announced, 1);
    let all = await rows();
    assert.strictEqual(all.length, before + 1);
    let last = all[all.length - 1];
    assert.deepStrictEqual(last.payload.commits.map((c) => c.subject), [REAL], 'the line names the real change, not the bumps');
    assert.strictEqual(last.payload.commits[0].hash, real);
    assert.strictEqual(last.payload.commit_count, 1);
    assert.deepStrictEqual(last.subject, { type: 'release', id: head }, 'the release is still the deployed head');
    require('openvibe-contracts').assertValid('live.release.deployed@1', last.payload);

    // One real change.
    head = commit('Chat: the deploy line skips bumps (#1882)', 'Opened by hand; scripts/pin-bump.js is only named here.');
    r = await dn.announce({ db, log: quiet, dir: repo });
    assert.strictEqual(r.announced, 1);
    all = await rows();
    last = all[all.length - 1];
    assert.deepStrictEqual(last.payload.commits.map((c) => c.subject), ['Chat: the deploy line skips bumps (#1882)']);
    assert.strictEqual(await db.getSetting(dn.SETTING), head);

    // Real changes that look like bumps are announced: a title that goes on past the bump, and a squash that took a
    // pin bot commit in (its message carries the bot's "Opened by" line).
    commit(PAST_BUMP);
    head = commit(TOOK_IN, TOOK_IN_BODY);
    r = await dn.announce({ db, log: quiet, dir: repo });
    assert.strictEqual(r.announced, 2, 'both real changes are announced');
    all = await rows();
    last = all[all.length - 1];
    assert.deepStrictEqual(last.payload.commits.map((c) => c.subject), [TOOK_IN, PAST_BUMP]);
    assert.strictEqual(await db.getSetting(dn.SETTING), head);

    // The home list and the chat line decide with one rule.
    assert.ok(homeRule && dn.BUMP_TITLE, 'both rules exported');
    assert.strictEqual(homeRule.source, dn.BUMP_TITLE.source, 'app-home.js HOME_BUMP_TITLE is deploy-notice.js BUMP_TITLE');

    // Ten commits, three visitor changes, one of them a title that only its files give away. The event
    // is the raw release: all ten, subjects untouched. The card's reading (the title rule, then Live's
    // /api/updates/held answer for the file lists the closed v1 wire cannot carry) shows the three.
    const repoGit = async (args) => { try { return git(...args); } catch { return ''; } };
    const summaries = require('../server/chat/deploy-summary').createDeploySummary({ gitRun: repoGit });
    const kept = ['Live: A channel page opens faster (#201)', 'Captions show their language (#202)', 'Make restream setup usable on phones (#203)'];
    const workshop = ['Main is red: fixture repaired', 'CI: retry build', 'Test: add fixture', 'Docs: guide', 'Refactor: split helper', 'Dependency update: lockfile'];
    for (const title of kept) commit(title);
    for (const title of workshop) commit(title);
    fs.mkdirSync(path.join(repo, 'test'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'test/fixture.txt'), 'synthetic\n');
    git('add', 'test/fixture.txt'); git('commit', '-qm', 'The unrelated output looks different (#204)');
    head = git('rev-parse', 'HEAD');
    r = await dn.announce({ db, log: quiet, dir: repo });
    assert.deepStrictEqual([r.announced, r.skipped, r.visible], [10, 0, 3], 'all ten reach the event; three are visitor news');
    all = await rows(); last = all.at(-1);
    assert.strictEqual(last.payload.commit_count, 10);
    assert.deepStrictEqual(last.payload.commits.map(c => c.subject), ['The unrelated output looks different (#204)', ...workshop.slice().reverse(), ...kept.slice().reverse()], 'raw subjects, newest first');
    assert.strictEqual(last.payload.commits[0].hash, head);
    assert.ok(last.payload.commits.every(c => !('files' in c)), 'v1 raw wire shape unchanged');
    require('openvibe-contracts').assertValid('live.release.deployed@1', last.payload);
    // The card's reading of the stored event: title rule alone gives four, Live's held answer takes the file-only one off.
    assert.strictEqual(dn.visibleCommits(last.payload.commits).length, 4, 'the title alone cannot tell the test-only commit');
    let held = await summaries.held(last.payload.commits.map(c => c.short));
    assert.deepStrictEqual(held, [head], '/api/updates/held names the test-only commit, and only it');
    assert.deepStrictEqual(dn.visibleCommits(last.payload.commits.filter(c => !held.includes(c.hash))).map(c => c.hash),
        last.payload.commits.slice(-3).map(c => c.hash), 'the card shows the three visitor changes');
    assert.deepStrictEqual(last.subject, { type: 'release', id: head });
    assert.strictEqual(await db.getSetting(dn.SETTING), head);

    // file-only-raw-event-preserved: a release whose only commit touched test files is still a release. The event is
    // queued with that raw commit and the marker moves with it (main's data path); only the card leaves it off.
    const fixtureRows = (await rows()).length;
    const prev = head;
    fs.writeFileSync(path.join(repo, 'test/fixture2.txt'), 'synthetic\n');
    git('add', 'test/fixture2.txt'); git('commit', '-qm', 'The output looks different again (#205)');
    head = git('rev-parse', 'HEAD');
    r = await dn.announce({ db, log: quiet, dir: repo });
    assert.deepStrictEqual([r.announced, r.skipped, r.visible], [1, 0, 0]);
    assert.ok(r.event_id, 'an event was queued');
    all = await rows(); last = all.at(-1);
    assert.strictEqual(all.length, fixtureRows + 1, 'files-only release: one durable live.release.deployed');
    assert.deepStrictEqual(last.payload.commits.map(c => [c.hash, c.subject]), [[head, 'The output looks different again (#205)']], 'the raw commit as Git has it');
    assert.deepStrictEqual([last.payload.commit_count, last.payload.previous, last.payload.commit], [1, prev, head]);
    require('openvibe-contracts').assertValid('live.release.deployed@1', last.payload);
    assert.strictEqual(await db.getSetting(dn.SETTING), head, 'and it is recorded as announced, in the same transaction');
    // A fresh server process (a deploy restarts Live) reads the new HEAD's file lists.
    held = await require('../server/chat/deploy-summary').createDeploySummary({ gitRun: repoGit }).held(last.payload.commits.map(c => c.short));
    assert.deepStrictEqual(held, [head], 'the card asks and leaves it off');
    assert.deepStrictEqual(await summaries.held(['zzz', '12']), [], 'nothing asked that is a hash: nothing held');

    // The same boot again: nothing new.
    r = await dn.announce({ db, log: quiet, dir: repo });
    assert.strictEqual(r.announced, 0);
    assert.strictEqual((await rows()).length, all.length);

    streamEvents._reset();
    stub.close();
    fs.rmSync(repo, { recursive: true, force: true });
    console.log('deploy-notice-news: bump-only releases post nothing; the event keeps the raw release (10 of 10, and a test-only one); the card shows 3 — all checks passed');
    process.exit(0);
})().catch((err) => { console.error(err); process.exit(1); });
