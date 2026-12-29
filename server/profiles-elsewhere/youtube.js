'use strict';
/**
 * The YouTube live broadcast's title and description (liveBroadcasts.list and liveBroadcasts.update, part=snippet,
 * scope youtube, which every link already has). Rules from developers.google.com/youtube/v3 (2026-12-28): a title is
 * 1 to 100 characters, a description at most 5000, neither takes < or >; an update must send the broadcast's
 * scheduledStartTime back, and leaves out what it does not name. Each list or update costs 1 unit of the day's quota
 * (counted with the go-live calls in platform-oauth.js); nothing is written once the quota is nearly used up.
 * The broadcast is the live one, else the next upcoming one: with neither there is nothing to change yet, and the
 * slot's title is the one go-live gives the broadcast it makes. So the page is not always the same one (pageMoves): its
 * kept versions are filed under the broadcast, and the owner's save or take-back names the broadcast it was shown.
 */
const oauth = () => require('../integrations/platform-oauth');
const { linkedConnection, siteWords, textProblems } = require('./linked');

const API = 'https://youtube.googleapis.com/youtube/v3/liveBroadcasts';

function fields() {
    return {
        name: { label: 'Broadcast title', max: 100, lines: 1 },
        description: { label: 'Broadcast description', max: 5000, ownerTypedOnly: true },
    };
}

function check(field, value) {
    if (field === 'name') return textProblems(value, { site: 'YouTube', what: 'title', max: 100, oneLine: true, noAngles: true, empty: false });
    if (field === 'description') return textProblems(value, { site: 'YouTube', what: 'description', max: 5000, noAngles: true });
    return [{ at: 0, words: 'YouTube has no such field.' }];
}

async function list(H, status) {
    oauth().ytQuotaNote(1);
    const out = await oauth().getJson(`${API}?part=id,snippet&broadcastStatus=${status}&broadcastType=all&maxResults=5`, H);
    return (out.items || [])[0] || null;
}

async function read(connection) {
    if (!connection?.token) throw Object.assign(new Error('YouTube is not linked on this slot.'), { status: 409 });
    const H = { Authorization: `Bearer ${connection.token}` };
    const b = (await list(H, 'active')) || (await list(H, 'upcoming'));
    if (!b) {
        throw Object.assign(new Error('There is no live or upcoming broadcast on YouTube: your title goes there when you go live.'),
            { status: 409, code: 'no-broadcast' });
    }
    const page = { name: b.snippet?.title || '', description: b.snippet?.description || '' };
    Object.defineProperty(page, 'raw', { value: { id: b.id, scheduledStartTime: b.snippet?.scheduledStartTime } });
    return page;
}

async function write(connection, changes, before) {
    const P = oauth();
    if (P.ytQuotaPressure() >= P.YT_QUOTA_HARD) {
        throw Object.assign(new Error('YouTube\'s daily allowance is nearly used up. It is kept for going live; try again tomorrow.'), { status: 429 });
    }
    const snippet = { scheduledStartTime: before.raw.scheduledStartTime };
    if (changes.name !== undefined) snippet.title = changes.name;
    if (changes.description !== undefined) snippet.description = changes.description;
    P.ytQuotaNote(1);
    try {
        await P.sendJson('PUT', `${API}?part=snippet`, { Authorization: `Bearer ${connection.token}` }, { id: before.raw.id, snippet });
    } catch (err) {
        if (err.status !== 400) throw err;
        return Object.keys(changes).map(field => ({ field, words: siteWords(err) }));
    }
    return [];
}

const account = (connection) => (connection?.id != null ? `youtube:${connection.id}` : null);
// One broadcast of one linked account: a version kept for one never goes over the next.
const pageKey = (connection, page) => `${account(connection)}/${page?.raw?.id || ''}`;

module.exports = {
    label: 'YouTube', noApi: 'YouTube has no way to edit your channel\'s About text from outside: only the broadcast.', fields, check, read, write, account, pageKey, pageMoves: true,
    connection: (userId, slotId) => linkedConnection('youtube', userId, slotId),
};
