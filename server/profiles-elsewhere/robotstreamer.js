'use strict';
/**
 * A robot's page on RobotStreamer: its name, description and button rows (docs/restreaming.md#your-page-there has the rules).
 * Every rule here was measured on robot 6980 on 2026-12-28. RobotStreamer saves only the whole account with all its
 * robots (a robot left out is deleted) and answers status true even when it refused a field: error[] names it.
 */
const rs = () => require('../integrations/robotstreamer-service');

const DESC_MAX = 7000;
const NAME_MAX = 140;
// Letters a-z, digits, space and . , < > = ? & : / - _ # ! $ — anything else is refused by RobotStreamer.
const DESC_CHAR = /[A-Za-z0-9 .,<>=?&:/\-_#!$]/;
const TAGS = { img: ['src', 'width', 'height'], br: [], a: ['href'] };
// RobotStreamer's own name for each field, as error[] reports it: robot_desc6980 (the panels' name is a guess).
const SITE_FIELD = { name: ['robot_name'], description: ['robot_desc'], panels: ['panels', 'robot_panels'] };
// Button rows: the most we have seen RobotStreamer take (12 rows of 6), and what we let a person type.
const ROWS_MAX = 12;
const BUTTONS_MAX = 6;
const ROW_LABEL_MAX = 100;
const LABEL_MAX = 40;
const COMMAND_MAX = 100;
const PRICE_MAX = 1000000;
const HEX = /^[0-9a-f]{6}$/i;
// What a row and a button are made of here; anything else (sound, alt_keycodes, keycode …) is kept as it was.
const ROW_KNOWN = ['label', 'buttons'];
const BUTTON_KNOWN = ['label', 'command', 'price', 'style'];

function fields() {
    return {
        name: { max: NAME_MAX, lines: 1 },
        description: {
            max: DESC_MAX, tags: TAGS, characters: 'a-z A-Z 0-9 space . , < > = ? & : / - _ # ! $',
            imageHosts: ['https://i.imgur.com/'], imageTypes: ['.gif', '.png', '.jpg'],
            // It is drawn as HTML in other people's browsers: only what the slot's owner typed goes in.
            ownerTypedOnly: true,
        },
        panels: {
            rows: ROWS_MAX, buttons: BUTTONS_MAX, rowLabel: ROW_LABEL_MAX, label: LABEL_MAX, command: COMMAND_MAX,
            price: { min: 0, max: PRICE_MAX }, colours: 'six hex digits, no #',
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

const isObj = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
const plainText = (v, max, what, where, out, { empty = false } = {}) => {
    if (typeof v !== 'string') return out.push({ at: where, words: `${where.words}: the ${what} must be text.` });
    if (!empty && !v.trim()) out.push({ at: where, words: `${where.words}: the ${what} is empty. Type one.` });
    if ([...v].length > max) out.push({ at: where, words: `${where.words}: the ${what} takes at most ${max} characters.` });
    if (/[\r\n\t]/.test(v)) out.push({ at: where, words: `${where.words}: the ${what} is one line. Take out the line break.` });
    if (/[<>]/.test(v)) out.push({ at: where, words: `${where.words}: leave < and > out of the ${what}.` });
};

/** The button rows' problems: { at: { row, button? }, words } with the row and button counted from 1. */
function checkPanels(rows) {
    if (!Array.isArray(rows)) return [{ at: {}, words: 'The button rows must be a list.' }];
    const out = [];
    if (rows.length > ROWS_MAX) out.push({ at: { row: ROWS_MAX + 1 }, words: `At most ${ROWS_MAX} rows. Take out ${rows.length - ROWS_MAX}.` });
    rows.forEach((row, i) => {
        const at = { row: i + 1, words: `Row ${i + 1}` };
        if (!isObj(row)) return out.push({ at, words: `${at.words} is not a row.` });
        const buttons = row.buttons == null ? [] : row.buttons;
        // A row without buttons is a headline: it needs its words. A row with buttons may go without.
        plainText(row.label ?? '', ROW_LABEL_MAX, 'label', at, out, { empty: Array.isArray(buttons) && buttons.length > 0 });
        if (!Array.isArray(buttons)) return out.push({ at, words: `${at.words}: the buttons must be a list.` });
        if (buttons.length > BUTTONS_MAX) out.push({ at, words: `${at.words}: at most ${BUTTONS_MAX} buttons in a row. Take out ${buttons.length - BUTTONS_MAX}.` });
        buttons.forEach((b, j) => {
            const where = { row: i + 1, button: j + 1, words: `Row ${i + 1}, button ${j + 1}` };
            if (!isObj(b)) return out.push({ at: where, words: `${where.words} is not a button.` });
            plainText(b.label, LABEL_MAX, 'label', where, out);
            plainText(b.command, COMMAND_MAX, 'command', where, out);
            const price = b.price === '' || b.price == null ? 0 : Number(b.price);
            if (!Number.isInteger(price) || price < 0 || price > PRICE_MAX) out.push({ at: where, words: `${where.words}: the price is a whole number from 0 to ${PRICE_MAX}.` });
            const style = b.style == null ? {} : b.style;
            for (const [k, name] of [['bg', 'colour'], ['text', 'text colour']]) {
                if (style[k] != null && style[k] !== '' && !HEX.test(String(style[k]))) out.push({ at: where, words: `${where.words}: the ${name} is six hex digits, like 2a6dd9.` });
            }
        });
    });
    return out.map(({ at, words }) => ({ at: { row: at.row, ...(at.button ? { button: at.button } : {}) }, words }));
}

/** The problems with a value, in plain words with where they are ({ at: character index, words }), or []. */
function check(field, value) {
    if (field === 'panels') return checkPanels(value);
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
const panelsOf = (r) => { const p = typeof r?.panels === 'string' ? parseRobot(r.panels) : r?.panels; return Array.isArray(p) ? p : []; };
const rowsOf = (r) => { const p0 = panelsOf(r)[0]; return Array.isArray(p0?.button_panels) ? p0.button_panels : []; };
// A key on robotstreamer.com presses a button (its page's code, measured 12-31): `keycode` and, on a free button, each
// of `alt_keycodes`, as a keyboard event's keyCode (38 is the up arrow, 87 is W).
const KEY = (v) => Number.isInteger(v) && v >= 8 && v <= 255;
const keysOf = (b) => {
    const alt = (Array.isArray(b.alt_keycodes) ? b.alt_keycodes : []).map(Number).filter(KEY).slice(0, 4);
    return { ...(KEY(Number(b.keycode)) ? { keycode: Number(b.keycode) } : {}), ...(alt.length ? { alt_keycodes: alt } : {}) };
};
const others = (o, known) => Object.fromEntries(Object.entries(isObj(o) ? o : {}).filter(([k]) => !known.includes(k) && k !== 'from'));

/**
 * What is written for the rows a person sent: their label, command, price and colours, and from the row or button each
 * came from (`from`: its row, or [row, button], counted from 0 in what was read) every field we do not know, such as
 * sound and alt_keycodes. A new button has none of those but its keys: a `keycode` and `alt_keycodes` sent with it (key
 * codes 8 to 255, four alternatives at most; Add steering buttons sends the arrows and W S A D). A kept version (take
 * back) is written as it was.
 */
function prepare(field, value, before, { trusted = false } = {}) {
    if (field !== 'panels' || trusted) return value;
    const old = before.panels || [];
    return value.map((row) => {
        const oldRow = Number.isInteger(row.from) ? old[row.from] : null;
        return { ...others(oldRow, ROW_KNOWN), label: String(row.label ?? ''), buttons: (row.buttons || []).map((b) => {
            const [r, i] = Array.isArray(b.from) ? b.from : [];
            const oldButton = Number.isInteger(r) && Number.isInteger(i) ? old[r]?.buttons?.[i] : null;
            const style = { ...(isObj(oldButton?.style) ? oldButton.style : {}) };
            for (const k of ['bg', 'text']) if (b.style?.[k]) style[k] = String(b.style[k]).toLowerCase();
            return { ...(oldButton ? others(oldButton, BUTTON_KNOWN) : keysOf(b)), label: b.label, command: b.command, price: b.price === '' || b.price == null ? 0 : Number(b.price), style };
        }) };
    });
}

/**
 * What "the same" means for button rows: what a person sees and sets, and the keys that press each button (a keycode
 * and its alternatives, as numbers), not the order RobotStreamer keeps its fields in. With the keys, a save that only
 * gives a button its keys is written, and a page there that dropped them is said as not kept.
 */
const keysView = (b) => [KEY(Number(b?.keycode)) ? Number(b.keycode) : null, (Array.isArray(b?.alt_keycodes) ? b.alt_keycodes : []).map(Number).filter(KEY)];
function view(field, value) {
    if (field !== 'panels') return value;
    return (Array.isArray(value) ? value : []).map((row) => [String(row?.label ?? ''), (row?.buttons || []).map((b) => [
        String(b?.label ?? ''), String(b?.command ?? ''), Number(b?.price || 0), String(b?.style?.bg || '').toLowerCase(), String(b?.style?.text || '').toLowerCase(),
        ...keysView(b)])]);
}
const userNameOf = (connection) => connection?.owner_name || rs().decodeToken(connection?.token)?.user_name || '';

/** The account a write locks and counts against: two slots of one RobotStreamer account share it. */
function account(connection) {
    const name = String(userNameOf(connection)).trim().toLowerCase();
    return name ? `robotstreamer:${name}` : null;
}

/** Where a page's kept versions are filed: one robot of one account. */
const pageKey = (connection) => `${account(connection)}/${connection.robot_id}`;

/** { name, description, panels }, and `raw` (settings and robots: what write() echoes back, never shown to anybody). */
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
    const page = { name: robot.robot_name || '', description: robot.robot_desc || '', panels: rowsOf(robot) };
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
    // The button rows go into the first panel; the panel's other fields, and any further panel, stay as they were.
    const panelsFor = (r) => {
        const had = typeof r.panels === 'string' ? (parseRobot(r.panels) ?? r.panels) : r.panels;
        if (!mine(r) || changes.panels === undefined) return had || [];
        const list = panelsOf(r);
        return [{ ...(isObj(list[0]) ? list[0] : {}), button_panels: changes.panels }, ...list.slice(1)];
    };
    const sendRobots = robots.map(r => ({
        robot_id: r.robot_id,
        robot_name: mine(r) && changes.name !== undefined ? changes.name : r.robot_name,
        robot_desc: (mine(r) && changes.description !== undefined ? changes.description : r.robot_desc) || '',
        tts_price: r.tts_price != null ? r.tts_price : '0',
        pip_camera_id: r.pip_camera_id || '',
        control_filter: r.control_filter || 'all',
        control_enabled: r.control_enabled != null ? r.control_enabled : 'true',
        panels: panelsFor(r),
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
        .filter(e => SITE_FIELD[field].some((n) => String(e?.field || '') === `${n}${connection.robot_id}`))
        .map(e => ({ field, words: String(e.error || 'RobotStreamer refused it.').replace(/^robot:\d+\s*/, '') })));
}

/** The slot's RobotStreamer connection, or null. The common part has already checked the slot is the person's. */
async function connection(userId, slotId) {
    return await require('../db/database').getRobotStreamerIntegrationForStream(userId, slotId);
}

module.exports = { label: 'RobotStreamer', fields, check, prepare, view, read, write, account, pageKey, connection, DESC_MAX, NAME_MAX };
