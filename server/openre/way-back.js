'use strict';
/**
 * The way back to Live's own restreaming keeps what the person changed on OpenRestream (the one-system plan, step 4).
 * Once the move is made, a person's changes land on OpenRestream and in Live's ref rows (destinations.js); Live's
 * restream_destinations rows are kept for the way back. Whatever the person changed there after the move is put on
 * those rows before Live restreams anything:
 *
 *   pull(userId)         every destination of the person's slots there → Live's row of the same number (the one it was
 *                        moved from, or a new one for a place added after the move): on/off, auto start, the name, the
 *                        address, quality, SRT latency, and Live's own fields from the ref (chat relay and channel, keep
 *                        the title, the site's answer, PowerChat, the linked account). A place no longer there (its ref
 *                        says it was, or the slot itself is no longer there) is switched off here and stays in the person's
 *                        list; a row only Live has (no ref) is left as it is: nothing is deleted on what
 *                        another service did not say. The ref rows of the rows written go: a later move matches
 *                        the rows again (refOf) and takes Live's own fields from them. Answers the names of the
 *                        fields that may be old (never a value): OpenRestream cannot be read (Live's own fields are
 *                        still written, they are Live's), or a key or SRT passphrase that never went through Live.
 *   keepKey(…)           OpenRestream never gives a key back, so a key typed in Live's tab or refreshed by Live
 *                        (linked-ingest.js) is written to Live's row at the moment OpenRestream takes it, as Live
 *                        keeps its keys; never into a log.
 *   sweep()              at boot, when LIVE_RESTREAM_BY (or OpenRestream's configuration) moved people back to Live
 *                        since the last boot: each of them is pulled, all at once, and their restream_by is 'live'
 *                        (check({ apply }) compares and moves them again). A stream of theirs starts, and the tab
 *                        reads, once their pull is done (settled()).
 * move.js look() (the person's own way back) and check() (a person kept on Live) pull under the move's gate.
 */
const db = require('../db/database');
const client = require('./openre-client');

const MODE_KEY = 'openre_restream_by_mode';   // app_state: who restreamed through OpenRestream at the last boot
// Of a place there, by Live's column names; the key and the SRT passphrase are write-only there.
const THERE = ['enabled', 'auto_start', 'name', 'server_url', 'quality_preset', 'custom_video_bitrate', 'custom_audio_bitrate',
    'custom_fps', 'custom_encoder_preset', 'srt_latency_ms'];
const OWN = ['channel_url', 'chat_relay', 'keep_title', 'page_error', 'powerchat_relay', 'powerchat_count_views', 'connection_id'];
const hintOf = (d) => String(d.stream_key_hint || '').replace(/^\*+/, '');

const thereOf = (d) => ({
    enabled: d.enabled ? 1 : 0, auto_start: d.auto_start ? 1 : 0, name: d.name || null, server_url: d.server_url || null,
    quality_preset: d.quality_preset || 'auto', custom_video_bitrate: d.custom_video_bitrate ?? null,
    custom_audio_bitrate: d.custom_audio_bitrate ?? null, custom_fps: d.custom_fps ?? null,
    custom_encoder_preset: d.custom_encoder_preset || null, srt_latency_ms: d.srt_latency_ms ?? null,
});
const ownOf = (ref) => Object.fromEntries(OWN.map((k) => [k, ref[k] ?? (k === 'chat_relay' || k === 'keep_title' ? 0 : null)]));

/** Live's row of this ref: updated, or made with the ref's number when `d` (the place there) says what it is. */
async function write(userId, ref, values, d = null) {
    const cols = Object.keys(values);
    const r = await db.run(`UPDATE restream_destinations SET ${cols.map((c) => `${c} = ?`).join(', ')}, updated_at = ov_now(),
        revision = revision + 1 WHERE id = ? AND user_id = ?`, [...cols.map((c) => values[c]), ref.id, userId]);
    if (r.changes || !d) return;
    const row = { platform: d.platform, managed_stream_id: ref.managed_stream_id, ...thereOf(d), ...ownOf(ref), ...values };
    const names = Object.keys(row);
    await db.run(`INSERT INTO restream_destinations (id, user_id, created_at, ${names.join(', ')})
        OVERRIDING SYSTEM VALUE VALUES (?, ?, ?, ${names.map(() => '?').join(', ')}) ON CONFLICT (id) DO NOTHING`,
    [ref.id, userId, ref.created_at || null, ...names.map((k) => row[k])]);
}

/** A key OpenRestream took from Live (typed in the tab, or refreshed from the linked account) goes on Live's row too. */
async function keepKey(userId, ref, d, key, serverUrl) {
    if (!ref || !key) return;
    await write(Number(userId), ref, { stream_key: key, ...(serverUrl ? { server_url: serverUrl } : {}) }, d);
}

/** This person's OpenRestream destinations → Live's rows. → the names of the fields that may be old ([]: none). */
async function pull(userId) {
    const uid = Number(userId);
    const { refOf } = require('./destinations');
    const stale = new Set();
    const subject = await require('../auth/identity-sync').subjectOf(uid).catch(() => null);
    const refs = await db.all('SELECT * FROM openre_destination_refs WHERE user_id = ?', [uid]);
    for (const slot of await db.getManagedStreamsByUserId(uid) || []) {
        let dests;
        try {
            if (!subject || !client.enabled()) throw new Error('not configured');
            const def = await client.streamForSlot(slot.id);
            // OpenRestream answered that it has no stream for this slot (removed there): none of its places are
            // there any more, so the rows its refs name are switched off below as for a removed place. A lookup
            // that fails throws instead, and Live's rows are kept as they are.
            dests = def ? await client.outputs.list(def.id, { subject }) : [];
            if (!Array.isArray(dests)) throw new Error('no list');
        } catch (err) {
            console.warn(`[OpenRe.Stream] way back of user ${uid}: slot ${slot.id} not read there (${err.message}); Live's rows kept`);
            for (const k of ['places', ...THERE]) stale.add(k);
            for (const ref of refs) if (Number(ref.managed_stream_id) === Number(slot.id)) await write(uid, ref, ownOf(ref));
            continue;
        }
        const there = new Set();
        for (const d of dests) {
            const ref = await refOf(uid, Number(slot.id), d);
            if (!ref) continue;
            there.add(d.id);
            const row = await db.get('SELECT stream_key, srt_passphrase FROM restream_destinations WHERE id = ? AND user_id = ?', [ref.id, uid]);
            const values = { ...thereOf(d), ...ownOf(ref) };
            if (!d.has_stream_key) values.stream_key = null;
            else if (!row || !row.stream_key || String(row.stream_key).slice(-4) !== hintOf(d)) stale.add('stream_key');
            if (!d.has_srt_passphrase) values.srt_passphrase = null;
            else if (!row || !row.srt_passphrase) stale.add('srt_passphrase');
            await write(uid, ref, values, d);
        }
        // No longer there (removed on openre.stream): off here, so nothing is sent to it, and still in the list.
        for (const ref of refs) {
            if (Number(ref.managed_stream_id) !== Number(slot.id) || there.has(ref.openre_id)) continue;
            await write(uid, ref, { enabled: 0 });
        }
        await db.run(`DELETE FROM openre_destination_refs WHERE user_id = ? AND managed_stream_id = ?
            AND id IN (SELECT id FROM restream_destinations WHERE user_id = ?)`, [uid, slot.id, uid]);
    }
    return [...stale];
}

// ── LIVE_RESTREAM_BY set back: everybody who left OpenRestream since the last boot ──
const pending = new Map();   // user id → the pull under way

const effective = () => (client.enabled() ? require('./restream-by').mode() : 'live');
/** Whether `mode` sends this person's restreams to OpenRestream (restream-by.js restreamBy, for any mode). */
const onOpenre = (mode, own) => (mode === 'person' ? own === 'openre' : mode === 'openre' ? own !== 'live' : false);

async function home(uid) {
    const stale = await pull(uid);
    await db.run("UPDATE users SET restream_by = 'live' WHERE id = ?", [uid]);
    if (stale.length) {
        await db.run(`INSERT INTO restream_moves (user_id, state, differs) VALUES (?, 'differs', ?) ON CONFLICT (user_id)
            DO UPDATE SET state = 'differs', differs = EXCLUDED.differs, updated_at = ov_now()`, [uid, stale.join(',')]);
    } else await db.run('DELETE FROM restream_moves WHERE user_id = ?', [uid]);
    console.log(`[OpenRe.Stream] user ${uid} is back on Live's restreaming (LIVE_RESTREAM_BY)${stale.length ? `; may be old: ${stale.join(', ')}` : ''}`);
}

/** Boot, before Live resumes any restream: registers each person's pull and answers; the pulls run on. */
async function sweep() {
    const now = effective();
    const before = await db.getState(MODE_KEY);
    if (!before || before === 'live' || before === now) return db.setState(MODE_KEY, now);
    const people = await db.all(`SELECT u.id, u.restream_by FROM users u WHERE u.id IN
        (SELECT user_id FROM restream_destinations UNION SELECT user_id FROM openre_destination_refs)`);
    const leaving = people.filter((p) => onOpenre(before, p.restream_by) && !onOpenre(now, p.restream_by)).map((p) => Number(p.id));
    for (const uid of leaving) {
        pending.set(uid, home(uid).catch((err) => console.warn(`[OpenRe.Stream] way back of user ${uid} failed: ${err.message}`))
            .finally(() => pending.delete(uid)));
    }
    Promise.all([...pending.values()]).then(() => db.setState(MODE_KEY, now))
        .catch((err) => console.warn(`[OpenRe.Stream] way back not recorded: ${err.message}`));
    if (leaving.length) console.log(`[OpenRe.Stream] ${leaving.length} people go back to Live's restreaming (LIVE_RESTREAM_BY ${before} → ${now})`);
}

/** Waits for this person's pull of the boot's way back, if one is under way. */
async function settled(userId) {
    const p = pending.get(Number(userId));
    if (p) await p;
}

module.exports = { pull, keepKey, sweep, settled, MODE_KEY, _pending: pending };
