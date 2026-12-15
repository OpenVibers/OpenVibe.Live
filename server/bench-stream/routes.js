'use strict';

const express = require('express');
const db = require('../db/database');
const { requireAuth } = require('../auth/auth');
const poll = require('./service');
const router = express.Router();

// A channel's round is the same answer for every viewer: one read per channel every 2 s serves them all (12-15: each
// viewer asked every 3 s, two database reads each). A missing channel is remembered as well.
const SHARED_MS = 2000;
const shared = new Map();
router.get('/channel/:username', async (req, res) => {
    res.set('Cache-Control', 'no-store');
    try {
        const key = String(req.params.username || '').toLowerCase();
        const hit = shared.get(key);
        if (hit && Date.now() - hit.at < SHARED_MS) return hit.status === 404 ? res.status(404).json({ error: 'Channel not found' }) : res.json(hit.body);
        const user = await db.getUserByUsername(req.params.username);
        if (shared.size > 2000) shared.clear();
        if (!user) { shared.set(key, { at: Date.now(), status: 404 }); return res.status(404).json({ error: 'Channel not found' }); }
        const body = { poll: await poll.current(user.id) };
        shared.set(key, { at: Date.now(), status: 200, body });
        return res.json(body);
    } catch (err) { console.warn('[BenchStream] read:', err.message); return res.status(503).json({ error: 'Bench is unavailable' }); }
});

router.get('/mine', requireAuth, async (req, res) => {
    res.set('Cache-Control', 'no-store');
    try { return res.json({ poll: await poll.current(req.user.id) }); }
    catch (err) { console.warn('[BenchStream] mine:', err.message); return res.status(503).json({ error: 'Bench is unavailable' }); }
});

router.post('/mine', requireAuth, async (req, res) => {
    res.set('Cache-Control', 'no-store');
    try {
        const b = req.body || {};
        return res.status(201).json({ poll: await poll.start(req.user.id, {
            kind: b.kind, prompt: b.prompt, durationSeconds: b.duration_seconds == null ? 60 : b.duration_seconds,
        }) });
    } catch (err) {
        if (/^(Choose|Write|Vote time|Go live|Finish|Sign in again)/.test(err.message)) return res.status(400).json({ error: err.message });
        console.warn('[BenchStream] start:', err.message);
        return res.status(503).json({ error: 'Bench could not start the round' });
    }
});

module.exports = router;
