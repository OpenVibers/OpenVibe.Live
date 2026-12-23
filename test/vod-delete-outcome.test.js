/**
 * Deleting a video says what happened to each stored copy (plan 16; OpenVibe.Media #799: Media's DELETE /vods/:id
 * answers `deletion: { state, copies: [{ where, file?, primary, result, retry_in_s?, reason? }] }`).
 *
 * DELETE /api/vods/:id passes Media's `deletion` on, checked (known states and results only, nothing else Media sends),
 * and `null` when Media answers without it. The delete sheet (public/js/vod-delete.js) turns it into one line per copy
 * and opens again after the delete when a copy is still being retried, so the creator sees which went and which did not.
 *
 *   node test/vod-delete-outcome.test.js
 */
'use strict';
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const vm = require('vm');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-vod-del-outcome-'));
process.env.DATA_DIR = tmp;
process.env.NODE_ENV = 'test';
const quiet = console.log;
console.log = (...a) => { if (!/^\[/.test(String(a[0]))) quiet(...a); };
console.warn = () => {};

let failures = 0;
async function check(name, fn) {
    try { await fn(); quiet('  ✓', name); } catch (e) { failures++; quiet('  ✗', name, '\n     ', e.stack || e.message); }
}

// The sheet, run in a VM with just enough of a DOM: elements keep their class, text and children.
function loadSheet() {
    const body = { children: [], append(...n) { for (const c of n) { c.parent = body; body.children.push(c); } } };
    const make = (tag) => {
        const e = {
            tag, className: '', textContent: '', children: [], attrs: {}, listeners: {}, open: false, parent: null,
            append(...n) { for (const c of n) { c.parent = e; e.children.push(c); } },
            setAttribute(k, v) { e.attrs[k] = v; },
            addEventListener(k, f) { (e.listeners[k] = e.listeners[k] || []).push(f); },
            showModal() { e.open = true; }, close() { e.open = false; }, focus() {},
            remove() { if (e.parent) e.parent.children = e.parent.children.filter((c) => c !== e); e.parent = null; },
        };
        return e;
    };
    const window = { api: async () => null };
    const context = { window, document: { body, createElement: make }, Promise, Number, Math, String, Array, Set };
    vm.runInNewContext(fs.readFileSync(path.join(__dirname, '..', 'public/js/vod-delete.js'), 'utf8'), context);
    const all = (n, out = []) => { out.push(n); for (const c of n.children || []) all(c, out); return out; };
    const text = (n) => all(n).map((x) => x.textContent).filter(Boolean).join(' | ');
    return { VodDelete: window.VodDelete, body, all, text };
}

(async () => {
    const db = require('../server/db/database');
    await db.initDb();
    const raw = db.getDb();

    const auth = require('../server/auth/auth');
    const signIn = async (req) => {
        const id = Number(req.headers['x-test-user'] || 0);
        const u = id ? await db.getUserById(id) : null;
        if (u) { req.user = u; req.authSource = 'network'; }
        return u;
    };
    auth.requireAuth = async (req, res, next) => ((await signIn(req)) ? next() : res.status(401).json({ error: 'Authentication required' }));
    auth.optionalAuth = async (req, res, next) => { await signIn(req); next(); };
    await raw.prepare(`INSERT INTO users (id, username, display_name, email, password_hash, role, created_at) OVERRIDING SYSTEM VALUE
                       VALUES (3, 'alice', 'alice', 'alice@x', 'x', 'streamer', '2025-01-01 00:00:00')`).run();

    const media = require('../server/media-client');
    const VODS = {};
    for (const id of [600, 601, 602]) VODS[id] = { id, user_id: 3, stream_id: null, title: `v${id}`, visibility: 'public', is_public: 1, status: 'ready' };
    const ANSWERS = {
        // R2 played it and refused the delete: Media retries in 30 s. Anything else Media sends stays behind.
        600: { message: 'VOD deleted; 1 stored copy still being deleted (retrying)', deletion: { state: 'retrying', bucket: 'secret-bucket', copies: [
            { where: 'local', primary: false, result: 'not_there', path: '/srv/media/vods/x.webm' },
            { where: 'b2', primary: false, result: 'deleted', key: 'vods/x.webm' },
            { where: 'r2', primary: true, result: 'retrying', retry_in_s: 30 },
            { where: '../etc', primary: false, result: 'deleted' },
            { where: 'local', file: 'master', primary: false, result: 'exploded' },
        ] } },
        601: { message: 'VOD deleted', deletion: { state: 'deleted', copies: [{ where: 'local', primary: true, result: 'deleted' }, { where: 'local', file: 'master', primary: false, result: 'deleted' }] } },
        602: { message: 'VOD deleted' },   // a Media from before #799
    };
    const missing = (what) => new media.MediaApiError(`${what} not found`, 404, { error: `${what} not found` });
    media.getVod = async (id) => { const v = VODS[Number(id)]; if (!v) throw missing('VOD'); return { ...v }; };
    media.deleteVod = async (id) => { delete VODS[Number(id)]; return ANSWERS[Number(id)]; };
    media.listVods = async () => ({ vods: [] });
    media.listClips = async () => ({ clips: [] });
    require('../server/comments-client').hideThreadOf = () => Promise.resolve();
    require('../server/events/search-media-documents').touchLater = () => {};

    const express = require('express');
    const app = express();
    app.use(express.json());
    app.use('/api/vods', require('../server/media-proxy/vods'));
    const server = http.createServer(app).listen(0);
    if (!server.listening) await new Promise((r) => server.once('listening', r));
    const del = (id) => new Promise((resolve, reject) => {
        const req = http.request({ port: server.address().port, path: `/api/vods/${id}`, method: 'DELETE', headers: { 'x-test-user': '3' } }, (res) => {
            let text = '';
            res.on('data', (c) => { text += c; });
            res.on('end', () => resolve({ status: res.statusCode, json: JSON.parse(text), text }));
        });
        req.on('error', reject);
        req.end();
    });

    const answers = {};
    try {
        await check('a copy Media is still retrying: passed on, checked, with when the next try is', async () => {
            const r = await del(600);
            assert.strictEqual(r.status, 200, r.text);
            assert.deepStrictEqual(r.json.deletion, { state: 'retrying', copies: [
                { where: 'local', primary: false, result: 'not_there' },
                { where: 'b2', primary: false, result: 'deleted' },
                { where: 'r2', primary: true, result: 'retrying', retry_in_s: 30 },
            ] }, 'no bucket, path or key; no unknown place or result');
            assert.deepStrictEqual(r.json.removed, {});
            answers.retrying = r.json;
        });

        await check('every copy gone: the same, and the delete is what it was', async () => {
            const r = await del(601);
            assert.strictEqual(r.status, 200, r.text);
            assert.strictEqual(r.json.deletion.state, 'deleted');
            assert.deepStrictEqual(r.json.deletion.copies[1], { where: 'local', file: 'master', primary: false, result: 'deleted' });
            answers.deleted = r.json;
        });

        await check('a Media without the report: deletion is null, and the delete still works', async () => {
            const r = await del(602);
            assert.strictEqual(r.status, 200, r.text);
            assert.strictEqual(r.json.deletion, null);
            assert.ok(!VODS[602]);
            answers.bare = r.json;
        });

        await check('the sheet names each copy and what happened to it, in plain words', async () => {
            const { VodDelete } = loadSheet();
            const lines = VodDelete.copies(answers.retrying.deletion);
            assert.deepStrictEqual(JSON.parse(JSON.stringify(lines)), [
                { label: 'Copy on our server', said: 'Was not there', tone: 'done' },
                { label: 'Cloud copy (B2)', said: 'Deleted', tone: 'done' },
                { label: 'Cloud copy (R2), the one that played', said: 'Still deleting: next try in 30 s', tone: 'wait' },
            ]);
            const stuck = VodDelete.copies({ state: 'incomplete', copies: [{ where: 'b2', result: 'failed', reason: 'not_configured' }, { where: 'local', file: 'master', result: 'failed' }, { where: 'r2', result: 'retrying', retry_in_s: 600 }] });
            assert.deepStrictEqual(stuck.map((l) => `${l.label}: ${l.said}`), [
                'Cloud copy (B2): Not deleted: this server cannot reach it',
                'Original file on our server: Not deleted yet: the daily clean-up removes it',
                'Cloud copy (R2): Still deleting: next try in 10 min',
            ]);
            assert.strictEqual(VodDelete.said(answers.deleted), 'Video deleted. Every stored copy is gone.');
            assert.strictEqual(VodDelete.said(answers.retrying), 'Video deleted');
            assert.strictEqual(VodDelete.said(answers.bare), 'Video deleted');
        });

        await check('after the delete the sheet opens again only while a copy is still going, and OK closes it', async () => {
            const { VodDelete, body, all, text } = loadSheet();
            await VodDelete.after(answers.deleted);
            await VodDelete.after(answers.bare);
            await VodDelete.after(null);
            assert.strictEqual(body.children.length, 0, 'nothing to show when every copy went or Media did not say');

            const closed = VodDelete.after(answers.retrying, { noun: 'Recording' });
            assert.strictEqual(body.children.length, 1);
            const dlg = body.children[0];
            assert.ok(dlg.open && dlg.tag === 'dialog' && /\bvod-del\b/.test(dlg.className), 'in the delete sheet');
            const words = text(dlg);
            assert.match(words, /Recording deleted/);
            assert.match(words, /still being deleted\. We keep trying on our own\./);
            assert.match(words, /Cloud copy \(B2\) \| Deleted/);
            assert.match(words, /Cloud copy \(R2\), the one that played \| Still deleting: next try in 30 s/);
            const rows = all(dlg).filter((n) => /vod-del-copy-row/.test(n.className));
            assert.deepStrictEqual(rows.map((n) => n.className.split(' ')[1]), ['is-done', 'is-done', 'is-wait']);
            const form = dlg.children[0];
            form.listeners.submit[0]({ preventDefault() {} });
            await closed;
            assert.strictEqual(body.children.length, 0, 'OK closes it');
        });

        await check('both pages show it after their delete; the rows use theme tokens', async () => {
            const read = (p) => fs.readFileSync(path.join(__dirname, '..', p), 'utf8');
            assert.match(read('public/js/dashboard.js'), /window\.VodDelete\.after\(r\);/);
            assert.match(read('public/js/broadcast.js'), /window\.VodDelete\.after\(r, \{ noun: 'Recording' \}\);/);
            const css = read('public/css/features/vod-delete.css');
            const rows = css.slice(css.indexOf('.vod-del-copies'));
            assert.ok(rows.length > 20 && !/#[0-9a-f]{3,6}\b|rgba?\(/i.test(rows), 'colours from the theme only');
        });
    } finally {
        server.close();
    }
    if (failures) { quiet(`${failures} failed`); process.exit(1); }
    quiet('vod delete outcome: all passed');
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
