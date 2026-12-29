'use strict';
/**
 * deploy-summary.js — one line saying what a run of deploys brings, for the chat's deploy card (public/js/chat.js
 * _deploySummary). The owner, 12-15: "have a brief description based on the data which updates as more of them combine
 * together and it leverages free ai usage or extremely cheap methods only".
 *
 *   GET /api/updates/summary?c=<short commit hashes, comma separated>  → { summary }
 *   GET /api/updates/held?c=<short commit hashes, comma separated>     → { held: [full hashes] }
 *
 * held: which of these commits touched only test, script, docs, workflow or lockfile files. The release event
 * (live.release.deployed) keeps every commit and carries no file lists, so the card asks here before it shows a
 * commit whose title alone looks like news. One git read of the last RECENT commits' files per minute, whatever is
 * asked; anything older or unknown is not held.
 *
 * The commits' subjects come from git (only commits among the release's last RECENT on HEAD: nobody can ask for a
 * summary of anything else). The cheapest model (role summary, 90 tokens) writes the line once per set of commits, and
 * the line is kept (a restart forgets: one run per set and restart; a run of deploys is a few sets a day). At most
 * AI_PER_HOUR runs an hour, and without AI the subjects themselves make the line. Nothing here runs at boot.
 */
const express = require('express');
const { execFile } = require('child_process');
const path = require('path');
const { visitorSubject, onlyWorkshopFiles } = require('../../public/js/deploy-news');
const { parseFileLists } = require('./deploy-notice');

const REPO_DIR = path.join(__dirname, '..', '..');
const MAX = 40;            // commits in one card
const RECENT = 300;        // how far back on HEAD a commit may be
const KEEP = 100;          // lines kept
const AI_PER_HOUR = 30;
const HELD_FOR_MS = 60 * 1000;   // how long one read of the recent file lists answers /held

const SYSTEM = [
    'You write one short line, at most 25 words, telling the people of a live-streaming site what a batch of updates brings them.',
    'Plain words, no jargon, no code names, no PR numbers, no emoji, no quotes. Start with what matters most to viewers and streamers.',
    'Answer with the line only.',
].join(' ');

const git = (args, timeout = 5000) => new Promise((resolve) => {
    execFile('git', ['-c', 'safe.directory=*', ...args], { cwd: REPO_DIR, encoding: 'utf8', timeout, maxBuffer: 2 * 1024 * 1024 }, (err, out) => resolve(err ? '' : String(out || '')));
});

/** The subjects of these commits, in the release's order, when each is among the last RECENT on HEAD. */
async function subjectsOf(shorts, { gitRun = git } = {}) {
    const raw = await gitRun(['--no-pager', 'log', `-n${RECENT}`, '--format=%H%x1f%s', 'HEAD']);
    const want = new Set(shorts);
    const selected = [];
    for (const line of raw.split('\n')) {
        const [hash, subject] = line.split('\x1f');
        if (!/^[0-9a-f]{40}$/.test(hash || '') || !subject) continue;
        if (![...want].some((s) => hash.startsWith(s))) continue;
        selected.push({ hash, subject });
    }
    if (!selected.length) return [];
    const lists = parseFileLists(await gitRun(['log', '--no-walk', '--format=%x1e%H', '--name-only', '--no-renames', ...selected.map(c => c.hash)]));
    const out = [];
    for (const { hash, subject } of selected) {
        const clean = visitorSubject(subject, lists.get(hash));
        if (clean) out.push(clean);
    }
    return out;
}

/** Without a model: the first subjects, shortened, and how many more. */
function plain(subjects) {
    if (!subjects.length) return '';
    const shortOf = (s) => s.split(/[:;(]/)[s.includes(':') ? 1 : 0].trim().replace(/\.$/, '') || s;
    const first = subjects.slice(0, 2).map(shortOf).map((s) => s.charAt(0).toUpperCase() + s.slice(1));
    const rest = subjects.length - first.length;
    return `${first.join('; ')}${rest > 0 ? `, and ${rest} more` : ''}.`.slice(0, 220);
}

function createDeploySummary({ llm = null, gitRun = git, now = () => Date.now(), filter = null } = {}) {
    const lines = new Map();   // key → Promise<string>
    let aiTimes = [];
    let heldRead = null;       // { at, set: Promise<Set of full hashes> }

    /** Full hashes among the last RECENT commits on HEAD whose files are all workshop files (a failed read: none). */
    function heldSet() {
        if (!heldRead || now() - heldRead.at >= HELD_FOR_MS) {
            const set = gitRun(['log', `-n${RECENT}`, '--format=%x1e%H', '--name-only', '--no-renames', 'HEAD']).then((raw) => {
                const out = new Set();
                for (const [hash, files] of parseFileLists(raw)) if (onlyWorkshopFiles(files)) out.add(hash);
                return out;
            }).catch(() => new Set());
            heldRead = { at: now(), set };
        }
        return heldRead.set;
    }

    /** → the full hashes of these short hashes that only touched workshop files. */
    async function held(shorts) {
        const list = [...new Set(shorts)].filter((h) => /^[0-9a-f]{7,40}$/.test(h)).slice(0, MAX);
        if (!list.length) return [];
        const set = await heldSet();
        return [...set].filter((hash) => list.some((s) => hash.startsWith(s)));
    }

    async function write(subjects) {
        const t = now();
        aiTimes = aiTimes.filter((x) => t - x < 3600_000);
        if (aiTimes.length >= AI_PER_HOUR) return plain(subjects);
        aiTimes.push(t);
        const model = llm || require('../ai/llm');
        const r = await model.complete({ role: 'summary', system: SYSTEM, user: subjects.map((s) => `- ${s}`).join('\n'), maxTokens: 90, temperature: 0.3,
            kind: 'deploy_summary', source: 'deploy-summary', timeoutMs: 15000 }).catch(() => null);
        let line = String((r && r.text) || '').split('\n').map((x) => x.trim()).find(Boolean) || '';
        line = line.replace(/^["'“”‘’]+|["'“”‘’]+$/g, '').replace(/\s+/g, ' ').trim().slice(0, 220);
        let f = filter;
        if (f === null) { try { f = require('./word-filter'); } catch { f = undefined; } }
        if (line.length < 8 || (f && f.check && !f.check(line).safe)) return plain(subjects);
        return line;
    }

    /** → the line for these short hashes ('' when none of them is a recent commit). */
    async function summary(shorts) {
        const list = [...new Set(shorts)].filter((h) => /^[0-9a-f]{7,40}$/.test(h)).slice(0, MAX);
        if (!list.length) return '';
        const key = list.map((h) => h.slice(0, 12)).sort().join(',');
        if (!lines.has(key)) {
            const p = subjectsOf(list, { gitRun }).then((subjects) => (subjects.length ? write(subjects) : '')).catch(() => '');
            lines.set(key, p);
            if (lines.size > KEEP) lines.delete(lines.keys().next().value);
            p.then((line) => { if (!line) lines.delete(key); });   // nothing found: asked again next time, not kept
        }
        return await lines.get(key);
    }

    const router = express.Router();
    router.get('/summary', async (req, res) => {
        const shorts = String(req.query.c || '').toLowerCase().split(',').map((x) => x.trim()).filter(Boolean);
        const line = await summary(shorts).catch(() => '');
        res.set('Cache-Control', 'public, max-age=300');
        res.json({ summary: line });
    });
    router.get('/held', async (req, res) => {
        const shorts = String(req.query.c || '').toLowerCase().split(',').map((x) => x.trim()).filter(Boolean);
        const list = await held(shorts).catch(() => []);
        res.set('Cache-Control', 'public, max-age=300');
        res.json({ held: list });
    });

    return { summary, held, router, plain };
}

const _default = createDeploySummary();
module.exports = { createDeploySummary, plain, subjectsOf, router: _default.router, summary: _default.summary, held: _default.held, AI_PER_HOUR, RECENT, HELD_FOR_MS };
