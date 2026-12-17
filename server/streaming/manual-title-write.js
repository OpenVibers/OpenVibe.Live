'use strict';

const STALE = Symbol('manual stream title source changed');
const same = (a, b) => String(a) === String(b);
const isLive = (r) => Number(r?.is_live) === 1;
const lockSlot = (db, msId, ownerId) => db.get(
    'SELECT id, title FROM managed_streams WHERE id = ? AND user_id = ? FOR UPDATE', [msId, ownerId]);
const current = (db, msId, ownerId) => db.get(
    'SELECT id FROM streams WHERE managed_stream_id = ? AND user_id = ? AND is_live = 1 ORDER BY id DESC LIMIT 1', [msId, ownerId]);
function elapsed(row, now) {
    const start = row.started_at;
    const ms = start instanceof Date ? start.getTime() :
        typeof start === 'string' ? Date.parse(/^\d{4}-\d{2}-\d{2} /.test(start) ? start.replace(' ', 'T') + 'Z' : start) : NaN;
    return Number.isFinite(ms) && ms <= now ? (now - ms) / 1000 : null;
}

async function recordExact(db, { userId, msId, streamId, title }) {
    const previous = await db.get('SELECT title FROM stream_title_history WHERE managed_stream_id = ? AND user_id = ? ORDER BY id DESC LIMIT 1', [msId, userId]);
    if (previous?.title !== title) {
        await db.run("INSERT INTO stream_title_history (user_id,managed_stream_id,stream_id,title,source,reason) VALUES (?,?,?,?,'streamer','Manual title edit')",
            [userId, msId, streamId, title]);
    }
}

function createManualTitleWrites({ db = require('../db/database'), engine, now = Date.now } = {}) {
    const mark = (facts) => (engine || require('./auto-title-v2')).markManualEdit(facts);
    return {
        async slot({ slot, fields }) {
            return db.tx(async () => {
                const locked = await lockSlot(db, slot.id, slot.user_id);
                if (!locked) return false;
                const changed = locked.title !== fields.title;
                if (changed) await mark({ msId: slot.id, userId: slot.user_id });
                await db.updateManagedStream(slot.id, slot.user_id, fields);
                if (changed) {
                    const live = await current(db, slot.id, slot.user_id);
                    await recordExact(db, { userId: slot.user_id, msId: slot.id, streamId: live?.id ?? null, title: fields.title });
                }
                return true;
            });
        },
        async session({ stream, title, update }) {
            const msId = stream.managed_stream_id, userId = stream.user_id, streamId = stream.id;
            try {
                return await db.tx(async () => {
                    // Match the worker's lock order: managed stream → title config → session. A conflicting
                    // title/ownership change fails closed instead of editing or fencing the wrong live stream.
                    if (!await lockSlot(db, msId, userId)) return false;
                    const args = [streamId, msId, userId];
                    const query = 'SELECT id,title,is_live,started_at FROM streams WHERE id = ? AND managed_stream_id = ? AND user_id = ?';
                    const before = await db.get(query, args);
                    if (!before) return false;
                    const active = isLive(before) && same((await current(db, msId, userId))?.id, streamId);
                    if (active && title !== before.title) await mark({ msId, userId, streamId });
                    const locked = await db.get(query + ' FOR UPDATE', args);
                    if (!locked || locked.title !== before.title || locked.is_live !== before.is_live) throw STALE;
                    await update();
                    if (title !== locked.title) {
                        await recordExact(db, { userId, msId, streamId, title });
                        const at = active ? elapsed(locked, now()) : null;
                        if (at !== null) await db.run("INSERT INTO stream_timeline_events (stream_id,user_id,kind,start_sec,text,label) VALUES (?,?, 'title', ?,?,'Manual title edit')",
                            [streamId, userId, at, title]);
                    }
                    return true;
                });
            } catch (err) {
                if (err === STALE) return false;
                throw err;
            }
        },
    };
}

module.exports = { createManualTitleWrites };
