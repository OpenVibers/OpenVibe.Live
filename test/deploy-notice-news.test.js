'use strict';
// Library bumps are not news (the owner, 12-24: "openvibe-sdk v0.243.0 (was v0.242.0)" was the newest change on the home
// page and Global chat announced it with a rocket). A commit titled only "<package> vX (was vY)", or that the pin bot
// wrote, is left out of the home "Recent Changes" list and out of the chat deploy line; a release of only bumps posts
// no line at all. Each is run against the real code: the home loader with a stubbed changelog feed, the deploy notice
// over a git repository of its own and a stubbed Events server.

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

// ── 1. The home list (public/js/app-home.js loadHomeChangelog) ──────────────
async function homeList(entries, { ok = true } = {}) {
    const src = fs.readFileSync(path.join(__dirname, '..', 'public/js/app-home.js'), 'utf8');
    const fn = /async function loadHomeChangelog\(\) \{[\s\S]*?\n\}\n/.exec(src);
    assert.ok(fn, 'loadHomeChangelog found');
    const container = { innerHTML: '', textContent: '', classList: { add() {} } };
    let drawn = null, asked = null;
    const real = require('openvibe-shared/shipped');
    const shipped = { API: real.API, isHousekeeping: real.isHousekeeping, scan() {}, appendDays(box, list) { drawn = list; } };
    const ctx = {
        document: { getElementById: (id) => (id === 'home-changelog' ? container : null) },
        loadShipped: async () => shipped,
        fetch: async (url) => { asked = url; return { ok, status: ok ? 200 : 503, json: async () => ({ entries }) }; },
    };
    vm.createContext(ctx);
    vm.runInContext(`${fn[0]};globalThis.run = loadHomeChangelog;`, ctx);
    await ctx.run();
    return { drawn, html: container.innerHTML, asked };
}
const entry = (subject, i, extra) => ({ service: 'live', subject, sha: String(i).padStart(7, '0'), deployed_at: new Date(Date.UTC(2026, 11, 24, 12, 0, 60 - i)).toISOString(), ...extra });

(async () => {
    // Only bumps: nothing to list.
    let r = await homeList([entry(BUMP, 1), entry('openvibe-contracts v0.494.0 (was v0.493.0) (#1875)', 2), entry('Internal tidy', 3, { kind: 'internal' })]);
    assert.strictEqual(r.drawn, null, 'a release of only bumps lists nothing');
    assert.match(r.html, /No recent changes/);
    // A bump and a real change: the real one alone.
    r = await homeList([entry(BUMP, 1), entry(REAL, 2)]);
    assert.deepStrictEqual(r.drawn.map((e) => e.subject), [REAL], 'the bump is left out, the real change stays');
    // One real change.
    r = await homeList([entry(REAL, 1)]);
    assert.deepStrictEqual(r.drawn.map((e) => e.subject), [REAL]);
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

    // The deploy card's one-line summary (server/chat/deploy-summary.js): a card Chat stored before this change may still
    // list a bump; its summary is written from the real changes only.
    const stubLog = async () => [`${'a'.repeat(40)}\x1f${BUMP}`, `${'b'.repeat(40)}\x1f${REAL}`].join('\n');
    assert.deepStrictEqual(await require('../server/chat/deploy-summary').subjectsOf(['aaaaaaa', 'bbbbbbb'], { gitRun: stubLog }),
        ['Home: Recent Changes leaves out library bumps'], 'the summary leaves the bump out');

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
    assert.strictEqual((await rows()).length, before, 'only bumps: no event, so no chat line');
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

    // The same boot again: nothing new.
    r = await dn.announce({ db, log: quiet, dir: repo });
    assert.strictEqual(r.announced, 0);
    assert.strictEqual((await rows()).length, all.length);

    streamEvents._reset();
    stub.close();
    fs.rmSync(repo, { recursive: true, force: true });
    console.log('deploy-notice-news: library bumps stay off the home list and the chat line; a release of only bumps posts nothing — all checks passed');
    process.exit(0);
})().catch((err) => { console.error(err); process.exit(1); });
