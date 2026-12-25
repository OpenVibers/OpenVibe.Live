'use strict';
// ═══════════════════════════════════════════════════════════════
// Deploy notices in chat — one tidy, rolling message instead of a line per restart.
//
// Only commits that were never announced are announced (site setting `deploy_last_announced`); a
// restart with no new code says nothing. The deploy is a durable OpenVibe.Events event,
// live.release.deployed (server/events/release-events.js), queued in the SAME transaction that
// records the commits as announced. OpenVibe.Chat consumes that event, stores the rolling message
// (folding consecutive deploys into ONE row by head commit — compatibility register C-84, proven on
// the 2026-09-23 22:14 UTC deploy) and broadcasts the card. With Events publishing off there is no
// other way to Chat (its ingress has no deploy endpoint), so the commits stay unannounced and the
// next boot tries again.
//
// Library bumps are not news (the owner, 12-24: "openvibe-sdk v0.243.0 (was v0.242.0)" got a rocket in Global chat):
// a commit whose whole title is a pin bot's title (BUMP_TITLE, the same rule as the home page's list) is left out of
// the line. A title that goes on past the bump ("openvibe-shared v4.15.0 (was v4.14.0), and a channel's footer …", #387)
// is a real change, and so is a squash whose message only quotes a bot commit it took in (#741 "Signed-in pages stop
// throwing: …" carries "Opened by scripts/pin-bump.js"). A deploy of only bumps posts no line at all; it is still
// recorded as announced, so it is never told later. /updates and GitHub keep every commit.
// ═══════════════════════════════════════════════════════════════
const { execFile } = require('child_process');
const path = require('path');

const REPO_DIR = path.join(__dirname, '..', '..');
const SETTING = 'deploy_last_announced';
const MAX_COMMITS = 40;

// scripts/pin-bump.js (OpenVibe.Shared) titles: "<library> <tag> (was <versions or commit <sha>>)" and "CI: pin the
// OpenVibe.Shared security workflow at <sha>", with the PR number GitHub adds. Nothing may follow them.
const BUMP_TITLE = /^(?:openvibe-[a-z][a-z0-9-]* v\d+\.\d+\.\d+[0-9A-Za-z.+-]* \(was [^()]+\)|CI: pin the OpenVibe\.Shared security workflow at [0-9a-f]{7,40})(?: \(#\d+\))?$/;
const isBumpTitle = (subject) => BUMP_TITLE.test(String(subject || '').trim());

const gitIn = (args, timeout = 5000, cwd = REPO_DIR) => new Promise((resolve) => {
    // -c safe.directory=*: the release layout's worktrees are root-owned and the service user only reads them.
    execFile('git', ['-c', 'safe.directory=*', ...args], { cwd, encoding: 'utf8', timeout, maxBuffer: 1024 * 1024 }, (err, out) => resolve(err ? '' : String(out || '')));
});

const FMT = '--pretty=format:%H%x1f%h%x1f%aI%x1f%s';
const parseLog = (raw) => raw.trim().split('\n').filter(Boolean).map((line) => {
    const [hash, short, date, ...rest] = line.split('\x1f');
    return { hash, short, date, subject: rest.join(' ').trim().slice(0, 200) };
}).filter(c => /^[0-9a-f]{40}$/.test(c.hash || ''));

/** A change a visitor would care about: anything but a pin bot's library bump. */
const isNews = (c) => Boolean(c && c.subject && !isBumpTitle(c.subject));

/** Commits on HEAD that have not been announced yet (newest first). */
async function newCommits(db, dir = REPO_DIR) {
    const git = (args, timeout) => gitIn(args, timeout, dir);
    const head = (await git(['rev-parse', 'HEAD'], 3000)).trim();
    if (!/^[0-9a-f]{40}$/.test(head)) return { head: '', previous: null, commits: [] };
    const last = String(await db.getSetting(SETTING) || '').trim();
    const previous = /^[0-9a-f]{40}$/.test(last) ? last : null;
    if (last === head) return { head, previous, commits: [] };
    let raw = '';
    if (/^[0-9a-f]{40}$/.test(last)) raw = await git(['--no-pager', 'log', FMT, '-n', String(MAX_COMMITS), `${last}..${head}`]);
    // First run, or history was rewritten: announce the current commit only, never a backlog.
    if (!raw.trim()) raw = await git(['--no-pager', 'log', FMT, '-n', '1', head]);
    return { head, previous, commits: parseLog(raw) };
}

/**
 * Announce this boot's new commits. Safe to call once after boot.
 * @returns {Promise<{ announced: number, event_id?: string|null }>}
 */
async function announce({ db, log = console, dir = REPO_DIR }) {
    const found = await newCommits(db, dir);
    const { head, previous } = found;
    if (!head || !found.commits.length) return { announced: 0 };
    const commits = found.commits.filter(isNews);

    // Live's outbox exists before the transaction (idempotent; null while Events is off).
    let outbox = null;
    try { outbox = require('../events/stream-events'); if (!outbox.init()) outbox = null; } catch (err) { log.warn('[Deploy notice] Events outbox unavailable:', err.message); outbox = null; }
    let eventId = null;
    // Recording the commits as announced and queueing live.release.deployed are one commit: the
    // event exists if and only if this deploy counts as announced.
    const recordDeploy = async () => {
        await db.setSetting(SETTING, head);
        if (outbox) {
            const env = await require('../events/release-events').record({ head, previous, commits });
            eventId = env ? env.event_id : null;
        }
    };
    const inTransaction = async (fn) => await db.getDb().tx(fn);

    // Live still decides what shipped; OpenVibe.Chat stores the rolling message and shows it (its
    // own copy of this module). It learns the commits from the live.release.deployed event only.
    // Chat's ingress has no deploy endpoint: with Events publishing off the commits are not
    // recorded as announced and the next boot tries again (OpenVibe.Chat docs/chat-ingress.md).
    if (!outbox) { log.warn('[Deploy notice] Events outbox unavailable; left unannounced for the next boot'); return { announced: 0, event_id: null }; }
    // Only bumps: no line. Recorded as announced, so the next deploy does not tell them (a failed write: the next boot
    // finds the same bumps and skips them again).
    if (!commits.length) {
        try { await db.setSetting(SETTING, head); } catch (err) { log.warn('[Deploy notice] bumps not recorded:', err.message); }
        return { announced: 0, skipped: found.commits.length, event_id: null };
    }
    try { await inTransaction(recordDeploy); } catch (err) { log.warn('[Deploy notice] not recorded:', err.message); return { announced: 0, event_id: null }; }
    outbox.kick();
    return { announced: commits.length, event_id: eventId };
}

module.exports = { announce, newCommits, parseLog, isNews, isBumpTitle, BUMP_TITLE, SETTING };
