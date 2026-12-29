'use strict';
/**
 * A robot's page on RobotStreamer: its name and description (docs/restreaming.md#your-page-there has the rules).
 * Every rule here was measured on robot 6980 on 2026-12-28. RobotStreamer saves only the whole account with all its
 * robots (a robot left out is deleted) and answers status true even when it refused a field: error[] names it.
 */
const rs = () => require('../integrations/robotstreamer-service');

const DESC_MAX = 7000;
const NAME_MAX = 140;
// Letters a-z, digits, space and . , < > = ? & : / - _ # ! $ — anything else is refused by RobotStreamer.
const DESC_CHAR = /[A-Za-z0-9 .,<>=?&:/\-_#!$]/;
const TAGS = { img: ['src', 'width', 'height'], br: [], a: ['href'] };
// RobotStreamer's own name for each field, as error[] reports it: robot_desc6980.
const SITE_FIELD = { name: 'robot_name', description: 'robot_desc' };

function fields() {
    return {
        name: { max: NAME_MAX, lines: 1 },
        description: {
            max: DESC_MAX, tags: TAGS, characters: 'a-z A-Z 0-9 space . , < > = ? & : / - _ # ! $',
            imageHosts: ['https://i.imgur.com/'], imageTypes: ['.gif', '.png', '.jpg'],
            // It is drawn as HTML in other people's browsers: only what the slot's owner typed goes in.
            ownerTypedOnly: true,
        },
    };
}

function charProblem(ch) {
    if (ch === '"' || ch === "'" || ch === '`') return 'A quote mark is not allowed there. Leave it out.';
    if (ch === '\n' || ch === '\r') return 'A line break is not allowed. Use <br> instead.';
    if (ch === '\t') return 'A tab is not allowed. Use a space.';
    if (ch === '@') return 'An @ is not allowed. Leave it out.';
    return `RobotStreamer does not take ${ch}. Use only plain letters a to z, digits, spaces and . , < > = ? & : / - _ # ! $`;
}

function checkTag(body, at, out) {
    const m = /^(\/?)([A-Za-z0-9]*)(.*?)\/?$/s.exec(body);
    const [, closing, rawName, rest] = m;
    const name = rawName.toLowerCase();
    if (!Object.hasOwn(TAGS, name)) return out.push({ at, words: `The tag <${closing}${rawName}> is not allowed. RobotStreamer takes only <img>, <br> and <a>.` });
    if (closing) {
        if (name !== 'a') out.push({ at, words: `Only a link closes: </${rawName}> is not needed. Leave it out.` });
        return;
    }
    const attrs = {};
    for (const part of rest.trim().split(/\s+/).filter(Boolean)) {
        const eq = part.indexOf('=');
        const key = (eq < 0 ? part : part.slice(0, eq)).toLowerCase();
        if (!TAGS[name].includes(key)) {
            out.push({ at, words: TAGS[name].length
                ? `<${name}> takes only ${TAGS[name].join(', ')}. Leave out ${key}.` : `<${name}> takes nothing more. Leave out ${key}.` });
            continue;
        }
        attrs[key] = eq < 0 ? '' : part.slice(eq + 1).replace(/^["'`]|["'`]$/g, '');   // the quote itself is its own problem
    }
    if (name === 'img') {
        const src = attrs.src;
        if (!src) out.push({ at, words: 'A picture needs its address: <img src=https://i.imgur.com/name.png>.' });
        else if (!/^https?:\/\/i\.imgur\.com\//i.test(src)) out.push({ at, words: 'A picture must be on imgur: its address starts with https://i.imgur.com/.' });
        else if (src.includes('?')) out.push({ at, words: 'Leave out the ? and what follows it in the picture address.' });
        else if (!/\.(gif|png|jpg)$/i.test(src)) out.push({ at, words: 'A picture address must end in .gif, .png or .jpg.' });
        for (const k of ['width', 'height']) {
            if (k in attrs && !/^\d{1,5}$/.test(attrs[k])) out.push({ at, words: `${k} takes a number of pixels, like 300.` });
        }
    }
}

/** The problems with a value, in plain words with where they are ({ at: character index, words }), or []. */
function check(field, value) {
    if (typeof value !== 'string') return [{ at: 0, words: 'This must be text.' }];
    const text = value;
    const len = [...text].length;
    if (field === 'name') {
        const out = [];
        if (!text.trim()) out.push({ at: 0, words: 'The name cannot be empty.' });
        if (len > NAME_MAX) out.push({ at: NAME_MAX, words: `The name is ${len} characters; RobotStreamer takes at most ${NAME_MAX}. Take out ${len - NAME_MAX}.` });
        const nl = text.search(/[\r\n]/);
        if (nl >= 0) out.push({ at: nl, words: 'A name is one line. Take out the line break.' });
        return out;
    }
    if (field !== 'description') return [{ at: 0, words: 'RobotStreamer has no such field.' }];
    const out = [];
    if (len > DESC_MAX) out.push({ at: DESC_MAX, words: `It is ${len} characters; RobotStreamer takes at most ${DESC_MAX}. Take out ${len - DESC_MAX}.` });
    let i = 0;
    for (const ch of text) {
        if (!DESC_CHAR.test(ch)) out.push({ at: i, words: charProblem(ch) });
        i += ch.length;
    }
    for (let at = text.indexOf('<'); at >= 0; at = text.indexOf('<', at + 1)) {
        if (text.startsWith('<!--', at)) {
            const end = text.indexOf('-->', at + 4);
            if (end < 0) { out.push({ at, words: 'This <!-- never closes. End it with -->.' }); break; }
            at = end + 2;
            continue;
        }
        const end = text.indexOf('>', at);
        const next = text.indexOf('<', at + 1);
        if (end < 0 || (next >= 0 && next < end)) { out.push({ at, words: 'This < never closes. End the tag with >, or leave the < out.' }); continue; }
        checkTag(text.slice(at + 1, end), at, out);
        at = end;
    }
    return out.sort((a, b) => a.at - b.at);
}

const parseRobot = (r) => { if (typeof r !== 'string') return r; try { return JSON.parse(r); } catch { return null; } };
const userNameOf = (connection) => connection?.owner_name || rs().decodeToken(connection?.token)?.user_name || '';

/** The account a write locks and counts against: two slots of one RobotStreamer account share it. */
function account(connection) {
    const name = String(userNameOf(connection)).trim().toLowerCase();
    return name ? `robotstreamer:${name}` : null;
}

/** Where a page's kept versions are filed: one robot of one account. */
const pageKey = (connection) => `${account(connection)}/${connection.robot_id}`;

/** { name, description, robot, settings }: settings and robot are what write() echoes back, never shown to anybody. */
async function read(connection) {
    const userName = userNameOf(connection);
    if (!connection?.token || !connection?.robot_id || !userName) throw Object.assign(new Error('RobotStreamer is not connected on this slot.'), { status: 409 });
    const settings = await rs()._rsApiPost('/v1/get_user_settings', { user_name: userName, token: connection.token });
    if (!settings || (settings.status && settings.status !== 'ok' && settings.status !== true)) {
        throw Object.assign(new Error('RobotStreamer did not let us read your page.'), { status: 502 });
    }
    const robots = (settings.robots || []).map(parseRobot).filter(Boolean);
    const robot = robots.find(r => String(r.robot_id) === String(connection.robot_id));
    if (!robot) throw Object.assign(new Error('This robot is not on your RobotStreamer account.'), { status: 404 });
    const page = { name: robot.robot_name || '', description: robot.robot_desc || '' };
    Object.defineProperty(page, 'raw', { value: { userName, settings, robots } });
    return page;
}

/**
 * Write the changed fields, echoing back the whole account and every robot. Answers [{ field, words }] for each
 * changed field RobotStreamer refused (its own words), [] when it took them all.
 */
async function write(connection, changes, before) {
    if (typeof changes.description === 'string' && changes.description.includes('"')) throw new Error('A double quote is never sent to RobotStreamer.');
    const { userName, settings, robots } = before.raw;
    const mine = (r) => String(r.robot_id) === String(connection.robot_id);
    const sendRobots = robots.map(r => ({
        robot_id: r.robot_id,
        robot_name: mine(r) && changes.name !== undefined ? changes.name : r.robot_name,
        robot_desc: (mine(r) && changes.description !== undefined ? changes.description : r.robot_desc) || '',
        tts_price: r.tts_price != null ? r.tts_price : '0',
        pip_camera_id: r.pip_camera_id || '',
        control_filter: r.control_filter || 'all',
        control_enabled: r.control_enabled != null ? r.control_enabled : 'true',
        panels: (typeof r.panels === 'string' ? (parseRobot(r.panels) ?? r.panels) : r.panels) || [],
        robot_delete: false,
    }));
    // The EXACT body /v2/set_user_settings expects: get_user_settings names some values differently
    // (chat_filter_type → filter_type_chat, chat_filter_enabled → filter_enable), so spreading it breaks the save.
    const body = {
        user_name: userName,
        token: connection.token,
        email: settings.email || '',
        avatar: settings.avatar || '',
        over18: !!settings.over18,
        nsfw_broadcaster: !!settings.nsfw_broadcaster,
        stream_key: settings.stream_key || '',
        filter_type_chat: settings.chat_filter_type || 'all',
        filter_enable: !!settings.chat_filter_enabled,
        chat_ip_throttling: !!settings.chat_ip_throttling,
        record_streams: settings.record_streams !== false,
        clip_streams: settings.clip_streams !== false,
        chat_filter_words: Array.isArray(settings.chat_filter_words) ? settings.chat_filter_words : [''],
        chat_limit: String(settings.chat_limit || '500'),
        subscription_icon: settings.subscription_icon || '',
        viewer_tags_enabled: settings.viewer_tags_enabled !== false,
        robots: sendRobots,
    };
    const res = await rs()._rsApiPost('/v2/set_user_settings', body);
    if (!res || (res.status !== true && res.status !== 'ok')) {
        return Object.keys(changes).map(field => ({ field, words: String(res?.status_readable || 'RobotStreamer did not save it.') }));
    }
    // Only an error about THIS robot's changed field is a refusal: { field: 'robot_desc6980', error: 'robot:6980 …' }.
    const errs = Array.isArray(res.error) ? res.error : [];
    return Object.keys(changes).flatMap(field => errs
        .filter(e => String(e?.field || '') === `${SITE_FIELD[field]}${connection.robot_id}`)
        .map(e => ({ field, words: String(e.error || 'RobotStreamer refused it.').replace(/^robot:\d+\s*/, '') })));
}

/** The slot's RobotStreamer connection, or null. The common part has already checked the slot is the person's. */
async function connection(userId, slotId) {
    return await require('../db/database').getRobotStreamerIntegrationForStream(userId, slotId);
}

module.exports = { label: 'RobotStreamer', fields, check, read, write, account, pageKey, connection, DESC_MAX, NAME_MAX };
