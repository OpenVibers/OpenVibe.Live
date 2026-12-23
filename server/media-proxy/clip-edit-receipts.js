'use strict';

const db = require('../db/database');
const uuid = /^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/i;

// An editor can outlive the tab's sign-in. Check the authenticated local user
// before reading private details or performing work on the editor's behalf.
function sameActor(req, res, next) {
    const expected = req.get('X-Clip-Actor');
    if (expected !== undefined && (!req.user || expected !== String(req.user.id))) {
        return res.status(409).json({ error: 'The signed-in account changed' });
    }
    next();
}

function receipt(req, res, next) {
    readReceipt(req, res).catch(next);
}

async function readReceipt(req, res) {
    res.set('Cache-Control', 'private, no-store');
    const { operation, id } = req.params;
    const row = uuid.test(operation) && /^\d+$/.test(id) && await db.get(
        'SELECT status, job_id FROM clip_edit_receipts WHERE operation = ? AND actor_id = ? AND clip_id = ?',
        [operation, req.user.id, id]);
    if (!row) return res.status(404).json({ error: 'No edit receipt' });
    res.json(row);
}

// For an editor request, finish the receipt even if the HTTP client has gone
// away. Store only the status and cut job, never the private title or response.
const pending = new Map();
function recorded(action) {
    // A tab can release its browser lock when closed before Media answers.
    // Queue by clip and run the normal permission checks after that wait.
    return (req, res, next) => {
        const id = req.params.id.replace(/^0+(?=\d)/, '');
        const write = (pending.get(id) || Promise.resolve()).then(() => run(req, res));
        const done = write.catch(next).finally(() => { if (pending.get(id) === done) pending.delete(id); });
        pending.set(id, done);
    };

    async function run(req, res) {
        const operation = req.get('X-Clip-Operation');
        if (!operation) return action(req, res);
        if (!uuid.test(operation) || !/^\d+$/.test(req.params.id)) return res.status(400).json({ error: 'Invalid clip edit' });
        await db.run("DELETE FROM clip_edit_receipts WHERE created_at < now() - interval '1 day'");
        const claimed = await db.get(
            'INSERT INTO clip_edit_receipts (operation, actor_id, clip_id) VALUES (?, ?, ?) ON CONFLICT DO NOTHING RETURNING operation',
            [operation, req.user.id, req.params.id]);
        if (!claimed) return res.status(409).json({ error: 'Edit already submitted', code: 'clip_edit_submitted' });
        const result = {
            code: 200,
            status(code) { this.code = code; return this; },
            json(body) { this.body = body; },
        };
        await action(req, result);
        await db.run('UPDATE clip_edit_receipts SET status = ?, job_id = ? WHERE actor_id = ? AND clip_id = ? AND operation = ?',
            [result.code, result.body?.job_id || null, req.user.id, req.params.id, operation]);
        res.status(result.code).json(result.body);
    }
}

module.exports = { sameActor, recorded, receipt };
