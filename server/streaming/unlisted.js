'use strict';
/**
 * Unlisted streams (migration 0078; the owner, 12-24: a stream that only feeds RobotStreamer has no place on the front
 * page, "and we also shouldn't have the AI analysis or transcriptions … it's just kind of a waste").
 *
 * An unlisted slot (managed_streams.unlisted) streams, chats, records and restreams like any other. What changes:
 *   seen      only at its own address /@name/slot; on no list, not on the channel page, in no count, map or search
 *   told      nobody: no live.stream.* event, no "is live" toast, no line in chat
 *   AI        rests: no frame descriptions, transcript, moments, auto clips or AI viewers; sound still waiting for the
 *             transcriber is thrown away, and what it wrote before leaves the public pages (media-proxy/hidden-streams.js)
 * The rules live where each thing is read: db.getListedStreams / listedSql / getChannelLiveStreams, live-events.js,
 * live-global.js, events/stream-events.js, and the AI jobs. This file is the moment the switch is pressed on air.
 */
const db = require('../db/database');

/** The slot's switch changed. Listed again on air it is on the lists at once, and the notice goes out with its next
 *  start. Going unlisted on air says "ended" to the sites that heard "started", and AI viewers leave. */
async function changed(slot) {
    require('../media-proxy/hidden-streams').forget(slot.user_id);
    // Search hears it now, not at the next scan: it still said "live", with the title.
    try { await require('../events/search-documents').publish(slot.user_id); } catch (e) { console.warn('[Unlisted] search:', e.message); }
    const live = await db.all('SELECT id FROM streams WHERE managed_stream_id = ? AND is_live = 1', [slot.id]);
    if (!live.length) return;
    if (slot.unlisted) {
        // Part of this session was hidden: never in a public dataset, not even when it is listed again before it ends.
        await db.run('UPDATE stream_dataset_eligibility SET public_whole_session = false WHERE stream_id = ANY(?)', [live.map((r) => Number(r.id))]);
        for (const row of live) {
            try { await require('../events/stream-events').leave(row.id); } catch (e) { console.warn('[Unlisted] leave event:', e.message); }
        }
    }
    try { await require('../ai/viewers').applyConfigForUser(slot.user_id); } catch (e) { console.warn('[Unlisted] AI viewers:', e.message); }
}

// 32 letters and digits, no 0/o/1/l: 15 of them are 75 random bits. The name starts with a letter, as a slot's must.
const NAME_LETTERS = 'abcdefghijkmnpqrstuvwxyz23456789';
function secretName() {
    return 'u' + [...require('crypto').randomBytes(15)].map((b) => NAME_LETTERS[b & 31]).join('');
}

/** An unlisted slot with no name gets one that cannot be guessed: its own address is then /@name/<that>, not its
 *  number, which counts up. Only a slot that still has no name is written, so two saves at once keep one name. */
async function nameIt(msId) {
    const r = await db.run("UPDATE managed_streams SET slug = ?, updated_at = ov_now() WHERE id = ? AND unlisted AND COALESCE(slug, '') = ''", [secretName(), msId]);
    return !!r.changes;
}

module.exports = { changed, nameIt, secretName };
