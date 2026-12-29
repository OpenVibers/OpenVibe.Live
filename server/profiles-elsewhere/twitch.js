'use strict';
/**
 * A Twitch channel: the stream title and category (PATCH /helix/channels, scope channel:manage:broadcast) and the
 * channel description (PUT /helix/users, scope user:edit). Rules from dev.twitch.tv/docs/api/reference (2026-12-28):
 * a title is at most 140 characters and never empty; a category is a name Twitch knows exactly (GET /helix/games);
 * a description is at most 300 characters, and Twitch takes out line breaks and turns < and > into &lt; and &gt;.
 * Panels, the banner and the offline image have no API (docs/restreaming.md#what-each-site-has-no-api-for).
 */
const oauth = () => require('../integrations/platform-oauth');
const { linkedConnection, siteWords, textProblems, sameText, sameName } = require('./linked');

const HELIX = 'https://api.twitch.tv/helix';
const BROADCAST = 'channel:manage:broadcast';

function fields() {
    return {
        name: { label: 'Stream title', max: 140, lines: 1, scope: BROADCAST },
        category: { label: 'Category', lines: 1, scope: BROADCAST, rule: 'a category name exactly as Twitch writes it' },
        description: { label: 'Channel description', max: 300, lines: 1, scope: 'user:edit', ownerTypedOnly: true },
    };
}

function check(field, value) {
    if (field === 'name') return textProblems(value, { site: 'Twitch', what: 'title', max: 140, oneLine: true, empty: false });
    if (field === 'category') return textProblems(value, { site: 'Twitch', what: 'category', oneLine: true, empty: false });
    if (field === 'description') return textProblems(value, { site: 'Twitch', what: 'description', max: 300, oneLine: true, noAngles: true });
    return [{ at: 0, words: 'Twitch has no such field.' }];
}

const same = (field, a, b) => (field === 'category' ? sameName(a, b) : sameText(a, b));

async function headers(connection) {
    const { clientId } = await oauth().getClientConfig('twitch');
    return { Authorization: `Bearer ${connection.token}`, 'Client-Id': clientId };
}

const notLinked = () => Object.assign(new Error('Twitch is not linked on this slot.'), { status: 409 });

async function read(connection) {
    if (!connection?.token || !connection.platform_user_id) throw notLinked();
    const H = await headers(connection);
    const id = encodeURIComponent(connection.platform_user_id);
    const ch = (await oauth().getJson(`${HELIX}/channels?broadcaster_id=${id}`, H)).data?.[0];
    if (!ch) throw Object.assign(new Error('Twitch did not find your channel.'), { status: 404 });
    const user = (await oauth().getJson(`${HELIX}/users?id=${id}`, H)).data?.[0];
    return { name: ch.title || '', category: ch.game_name || '', description: user?.description || '' };
}

/**
 * [{ field, words }] for each field Twitch refused, in its words; [] when it took them all. A category Twitch does not
 * have sends nothing at all, and a refused title or category leaves the description unsent. The description is its own
 * call after them: refused there, the title already changed, and index.js keeps what stood there so it can be taken back.
 */
async function write(connection, changes) {
    const H = await headers(connection);
    const refused = [];
    const body = {};
    if (changes.name !== undefined) body.title = changes.name;
    if (changes.category !== undefined) {
        const game = (await oauth().getJson(`${HELIX}/games?name=${encodeURIComponent(changes.category.trim())}`, H)).data?.[0];
        if (game) body.game_id = String(game.id);
        else return [{ field: 'category', words: `Twitch has no category named ${changes.category.trim()}. Write it as Twitch does.` }];
    }
    if (Object.keys(body).length) {
        try {
            await oauth().sendJson('PATCH', `${HELIX}/channels?broadcaster_id=${encodeURIComponent(connection.platform_user_id)}`, H, body);
        } catch (err) {
            if (err.status !== 400) throw err;
            for (const [field, key] of [['name', 'title'], ['category', 'game_id']]) if (key in body) refused.push({ field, words: siteWords(err) });
            return refused;
        }
    }
    if (changes.description !== undefined) {
        try {
            await oauth().sendJson('PUT', `${HELIX}/users?description=${encodeURIComponent(changes.description)}`, H);
        } catch (err) {
            if (err.status !== 400) throw err;
            refused.push({ field: 'description', words: siteWords(err) });
        }
    }
    return refused;
}

const account = (connection) => (connection?.platform_user_id ? `twitch:${connection.platform_user_id}` : null);

module.exports = {
    label: 'Twitch', noApi: 'Twitch has no way to edit panels from outside.', fields, check, same, read, write, account, pageKey: account,
    connection: (userId, slotId) => linkedConnection('twitch', userId, slotId),
};
