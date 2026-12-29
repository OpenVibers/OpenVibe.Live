'use strict';
/**
 * A Kick channel's stream title and category (PATCH /public/v1/channels, scope channel:write). Rules from
 * docs.kick.com/apis/channels (2026-12-28): stream_title has at least 1 character (no longest is documented: Kick's
 * own refusal is shown), category_id is a category Kick has (GET /public/v2/categories?name=). The channel
 * description can be read but has no write in the public API.
 */
const oauth = () => require('../integrations/platform-oauth');
const { linkedConnection, siteWords, textProblems, sameText, sameName } = require('./linked');

const API = 'https://api.kick.com/public';

function fields() {
    return {
        name: { label: 'Stream title', lines: 1, scope: 'channel:write' },
        category: { label: 'Category', lines: 1, scope: 'channel:write', rule: 'a category name Kick has' },
    };
}

function check(field, value) {
    if (field === 'name') return textProblems(value, { site: 'Kick', what: 'title', oneLine: true, empty: false });
    if (field === 'category') return textProblems(value, { site: 'Kick', what: 'category', oneLine: true, empty: false });
    return [{ at: 0, words: 'Kick has no such field.' }];
}

const same = (field, a, b) => (field === 'category' ? sameName(a, b) : sameText(a, b));
const H = (connection) => ({ Authorization: `Bearer ${connection.token}` });

async function read(connection) {
    if (!connection?.token) throw Object.assign(new Error('Kick is not linked on this slot.'), { status: 409 });
    const ch = (await oauth().getJson(`${API}/v1/channels`, H(connection))).data?.[0];
    if (!ch) throw Object.assign(new Error('Kick did not find your channel.'), { status: 404 });
    return { name: ch.stream_title || '', category: ch.category?.name || '' };
}

/** [{ field, words }] Kick refused; a category Kick does not have sends nothing, the title with it neither. */
async function write(connection, changes) {
    const refused = [];
    const body = {};
    if (changes.name !== undefined) body.stream_title = changes.name;
    if (changes.category !== undefined) {
        const name = changes.category.trim();
        const found = (await oauth().getJson(`${API}/v2/categories?name=${encodeURIComponent(name)}&limit=25`, H(connection))).data || [];
        const cat = found.find(c => sameName(c.name, name));
        if (cat) body.category_id = Number(cat.id);
        else return [{ field: 'category', words: `Kick has no category named ${name}. Write it as Kick does.` }];
    }
    if (!Object.keys(body).length) return refused;
    try {
        await oauth().sendJson('PATCH', `${API}/v1/channels`, H(connection), body);
    } catch (err) {
        if (err.status !== 400) throw err;
        for (const [field, key] of [['name', 'stream_title'], ['category', 'category_id']]) if (key in body) refused.push({ field, words: siteWords(err) });
    }
    return refused;
}

const account = (connection) => (connection?.id != null ? `kick:${connection.id}` : null);

module.exports = {
    label: 'Kick', noApi: 'Kick has no way to edit your channel description from outside.', fields, check, same, read, write, account, pageKey: account,
    connection: (userId, slotId) => linkedConnection('kick', userId, slotId),
};
