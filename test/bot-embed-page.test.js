/**
 * The channel page's OpenVibe.Bot robot panel (roadmap T15 R9, public/js/bot-embed.js).
 *
 * (a) iframeAttrs/mount on a tiny fake DOM: the sim.rover embed yields one sandboxed iframe, a new url
 *     replaces it, the same url keeps it, and javascript:/data:/plain-http/non-embed/missing urls show nothing.
 * (b) End to end with the real routers on a temp database: flag on + a channel bound to a sim.rover robot →
 *     the channel GET carries the url the iframe uses; flag off → no bot_embed, and the page code
 *     (app-channel.js's _applyBotEmbed, run against a fake ov) requests nothing and adds nothing.
 * (c) The dashboard's binding card (dashboard.js) shows only with the flag on, saves, unbinds and shows server errors.
 * (d) Drive from the framed panel (Maticus, 2026-10-26: driving took a popup and a second sign-in): listen() answers
 *     the panel's ticket request and refusal only from that frame and Bot's origin, for this robot; and
 *     POST /api/streams/channel/:username/bot/ticket asks Bot (a stub) for a ticket as the viewer, for the channel's
 *     own robot only, saying Bot's refusal in plain words.
 *
 *   node test/bot-embed-page.test.js
 */
'use strict';
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');

process.env.NODE_ENV = 'test';
delete process.env.LIVE_BOT_EMBED;
delete process.env.LIVE_BOT_URL;
const quiet = console.log;
console.log = (...a) => { if (!/^\[/.test(String(a[0]))) quiet(...a); };

const BotEmbed = require('../public/js/bot-embed.js');

const SIM = { enabled: true, robot_id: 'rob_sim123', url: 'https://openvibe.bot/panel/rob_sim123/embed', controls_mode: 'panel' };
const SANDBOX = 'allow-scripts allow-same-origin allow-popups allow-popups-to-escape-sandbox allow-forms';

// Just enough DOM for mount(): elements with attributes, children, hidden and a section parent.
function fakeDom() {
    const doc = {
        created: 0,
        createElement(tag) {
            doc.created++;
            const attrs = {};
            return {
                tagName: tag.toUpperCase(), ownerDocument: doc, attrs,
                setAttribute(k, v) { attrs[k] = String(v); },
                getAttribute(k) { return k in attrs ? attrs[k] : null; },
            };
        },
    };
    const section = { hidden: true };
    const container = {
        ownerDocument: doc, parentNode: section, children: [],
        get firstChild() { return this.children[0] || null; },
        replaceChildren(...nodes) { this.children = nodes; },
        closest(sel) { return sel === 'section' ? section : null; },
    };
    return { doc, section, container };
}

let failures = 0;
async function check(name, fn) {
    try { await fn(); console.log('  ✓', name); }
    catch (e) { failures++; console.log('  ✗', name, '\n     ', e.stack.split('\n').slice(0, 3).join('\n      ')); }
}

(async () => {
    await check('iframeAttrs: the sim.rover embed gives the exact iframe attributes', () => {
        assert.deepStrictEqual(BotEmbed.iframeAttrs(SIM), {
            src: 'https://openvibe.bot/panel/rob_sim123/embed?video=0',
            title: 'Robot control panel',
            loading: 'lazy',
            referrerpolicy: 'strict-origin-when-cross-origin',
            allow: 'gamepad',
            sandbox: SANDBOX,
        });
        assert.strictEqual(BotEmbed.iframeAttrs({ url: 'http://localhost:3020/panel/rob_sim123/embed' }).src,
            'http://localhost:3020/panel/rob_sim123/embed?video=0', 'http://localhost is allowed for development');
    });

    await check('iframeAttrs: bad, unsafe and missing urls give null', () => {
        const bad = [undefined, null, {}, { enabled: true, robot_id: null, url: null }, { url: '' }, { url: 42 },
            { url: 'javascript:alert(1)//embed' }, { url: 'data:text/html,<b>x</b>/embed' },
            { url: 'http://evil.example/panel/rob_sim123/embed' }, { url: 'https://openvibe.bot/panel/rob_sim123' },
            { url: 'https://openvibe.bot/panel/rob_sim123/embed/x' }, { url: 'https://u:p@openvibe.bot/panel/rob_sim123/embed' },
            { url: '//openvibe.bot/panel/rob_sim123/embed' }, { url: 'not a url' }];
        assert.deepStrictEqual(bad.map((b) => BotEmbed.iframeAttrs(b)), bad.map(() => null));
    });

    await check('mount: one iframe with the embed src, section shown; same url keeps it, a new url replaces it', () => {
        const { doc, section, container } = fakeDom();
        const f1 = BotEmbed.mount(container, SIM);
        assert.strictEqual(container.children.length, 1);
        assert.strictEqual(f1.tagName, 'IFRAME');
        assert.strictEqual(f1.getAttribute('src'), `${SIM.url}?video=0`);
        assert.strictEqual(f1.getAttribute('sandbox'), SANDBOX);
        assert.strictEqual(f1.getAttribute('allow'), 'gamepad');
        assert.strictEqual(f1.getAttribute('title'), 'Robot control panel');
        assert.strictEqual(section.hidden, false);
        assert.strictEqual(BotEmbed.mount(container, SIM), f1, 'a refresh keeps the frame (and its session)');
        assert.strictEqual(doc.created, 1);
        const other = { enabled: true, robot_id: 'rob_other1', url: 'https://openvibe.bot/panel/rob_other1/embed' };
        const f2 = BotEmbed.mount(container, other);
        assert.notStrictEqual(f2, f1);
        assert.deepStrictEqual(container.children, [f2]);
        assert.strictEqual(f2.getAttribute('src'), `${other.url}?video=0`);
    });

    await check('mount: unbound, absent or unsafe embeds remove the frame and hide the section', () => {
        for (const be of [undefined, { enabled: true, robot_id: null, url: null }, { url: 'javascript:alert(1)//embed' }, { url: 'http://evil.example/x/embed' }]) {
            const { doc, section, container } = fakeDom();
            BotEmbed.mount(container, SIM);
            assert.strictEqual(BotEmbed.mount(container, be), null);
            assert.deepStrictEqual(container.children, []);
            assert.strictEqual(section.hidden, true);
            assert.strictEqual(doc.created, 1);
        }
        assert.strictEqual(BotEmbed.mount(null, SIM), null, 'no container (another page) is a no-op');
    });

    await check('modes: the viewer\'s remembered choice beats the streamer\'s default, and the frame asks for that view', () => {
        const overlayDefault = { ...SIM, controls_mode: 'overlay' };
        assert.strictEqual(BotEmbed.effectiveMode(SIM, null), 'panel', 'no default and no choice: under the video');
        assert.strictEqual(BotEmbed.effectiveMode(overlayDefault, null), 'overlay', 'the streamer put them on the video');
        assert.strictEqual(BotEmbed.effectiveMode(overlayDefault, 'panel'), 'panel', 'a viewer may move them under the video');
        assert.strictEqual(BotEmbed.effectiveMode(SIM, 'overlay'), 'overlay', 'and onto it');
        assert.strictEqual(BotEmbed.effectiveMode(overlayDefault, 'hidden'), 'hidden', 'or hide them');
        assert.strictEqual(BotEmbed.effectiveMode(overlayDefault, 'bogus'), 'overlay', 'a bad stored value is ignored');
        assert.strictEqual(BotEmbed.effectiveMode({ ...SIM, controls_mode: 'bogus' }, null), 'panel', 'a bad streamer default is panel');
        // Ask 353 (2026-11-11): a fourth place, a row under the video; on a phone held upright the panel starts on the video.
        // 12-01, the owner: the row and the panel are one; pop-out and hide are icons. A stored or default row is the panel.
        assert.deepStrictEqual(BotEmbed.VIEW_MODES, ['overlay', 'panel', 'controllers', 'window', 'hidden']);
        // The Controllers tab (12-01): Bot's setup view for gamepads and flight sticks.
        assert.strictEqual(BotEmbed.effectiveMode(SIM, 'controllers'), 'controllers');
        assert.strictEqual(BotEmbed.iframeAttrs(SIM, { mode: 'controllers' }).src, 'https://openvibe.bot/panel/rob_sim123/embed?mode=controllers&video=0');
        // Controllers keeps the controls on the video (12-12, Maticus: the game vanished and the stick stopped driving).
        {
            const page = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'app-channel.js'), 'utf8');
            assert.match(page, /\} else if \(mode === 'controllers' && slot\) \{\n\s+\/\/ [^\n]*\n\s+slot\.hidden = false;\n\s+_applyBotEmbed\.frame = mountIn\(slot, 'overlay', false\);\n\s+box\.hidden = false;\n\s+if \(section\) section\.hidden = false;\n\s+mountSetup\(box\);/, 'the controls on the video, the setup under it');
            assert.match(page, /if \(_botSetupStop\) \{ _botSetupStop\(\); _botSetupStop = null; \}/, 'a change of place stops both');
            assert.match(page, /pageEl\.classList\.toggle\('ch-bot-overlay', mode === 'overlay' \|\| mode === 'controllers'\)/);
        }
        assert.strictEqual(BotEmbed.effectiveMode(SIM, 'window'), 'window', 'a computer may pop the panel out');
        assert.strictEqual(BotEmbed.effectiveMode(SIM, 'window', { phone: true }), 'panel', 'a phone keeps it in the Robot tab');
        assert.strictEqual(BotEmbed.effectiveMode(SIM, null, { phone: true }), 'overlay', 'a phone starts with the controls on the video, so the chat keeps its room');
        assert.strictEqual(BotEmbed.effectiveMode({ ...SIM, controls_mode: 'compact' }, null, { phone: true }), 'panel', 'a streamer\'s old row is the panel');
        assert.strictEqual(BotEmbed.effectiveMode(overlayDefault, null, { phone: true }), 'overlay', 'the streamer\'s on-the-video stays on a phone');
        assert.strictEqual(BotEmbed.effectiveMode({ ...SIM, controls_mode: 'compact' }, null), 'panel', 'a streamer\'s old row default is the panel');
        assert.strictEqual(BotEmbed.effectiveMode(SIM, 'compact'), 'panel', 'and a viewer\'s remembered row');
        assert.strictEqual(BotEmbed.effectiveMode(SIM, 'panel', { phone: true }), 'panel', 'a viewer\'s own choice beats the phone default');
        // The page already plays the stream: every frame asks Bot for no second video (?video=0).
        assert.strictEqual(BotEmbed.iframeAttrs(SIM, { mode: 'overlay' }).src, 'https://openvibe.bot/panel/rob_sim123/embed?mode=overlay&video=0');
        assert.strictEqual(BotEmbed.iframeAttrs(SIM, { mode: 'bogus' }), null, 'only the three views');
        assert.strictEqual(BotEmbed.iframeAttrs(SIM).src, `${SIM.url}?video=0`, 'the default is the plain embed url, without a second video');
        const saved = new Map();
        const win = { localStorage: { getItem: (k) => (saved.has(k) ? saved.get(k) : null), setItem: (k, v) => saved.set(k, String(v)) } };
        assert.strictEqual(BotEmbed.readChoice(win, 'rover', 'rob_sim123'), null);
        assert.strictEqual(BotEmbed.writeChoice(win, 'rover', 'rob_sim123', 'overlay'), true);
        assert.strictEqual(BotEmbed.readChoice(win, 'rover', 'rob_sim123'), 'overlay');
        assert.strictEqual(BotEmbed.readChoice(win, 'other', 'rob_sim123'), null, 'per channel');
        assert.strictEqual(BotEmbed.readChoice(win, 'rover', 'rob_other'), null, 'per robot');
        assert.strictEqual(BotEmbed.choiceKey('rover', 'rob_sim123'), 'ov:live:bot-controls:rover:rob_sim123');
        assert.strictEqual(BotEmbed.writeChoice(win, 'rover', 'rob_sim123', 'bogus'), false);
        assert.strictEqual(BotEmbed.writeChoice({ localStorage: { setItem() { throw new Error('blocked'); } } }, 'rover', 'rob_sim123', 'panel'), false, 'a browser that refuses storage is harmless');
    });

    await check('clipPathFor: the controls\' rectangles become one clip path; malformed boxes are ignored', () => {
        assert.strictEqual(BotEmbed.clipPathFor([{ x: 10, y: 20, w: 44, h: 44 }]),
            'path("M10 20 H54 V64 H10 Z")');
        assert.strictEqual(BotEmbed.clipPathFor([{ x: 0, y: 0, w: 132, h: 132 }, { x: 300.4, y: 240.2, w: 44, h: 132 }]),
            'path("M0 0 H132 V132 H0 Z M300 240 H344 V372 H300 Z")');
        assert.strictEqual(BotEmbed.clipPathFor([{ x: 0, y: 0, w: 0, h: 44 }, { x: 'no', y: 1, w: 2, h: 3 }, null]), null);
        assert.strictEqual(BotEmbed.clipPathFor('nope'), null);
        const tooMany = Array.from({ length: 20 }, (_, i) => ({ x: i, y: i, w: 4, h: 4 }));
        assert.strictEqual((BotEmbed.clipPathFor(tooMany).match(/M/g) || []).length, 12, 'at most the known twelve boxes');
    });

    await check('page wiring: the script is its own lazy feature and the section starts hidden', () => {
        const features = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'public', 'features.json'), 'utf8')).features;
        assert.deepStrictEqual(features.botEmbed.js, ['/js/bot-embed.js']);
        const everywhere = Object.entries(features).filter(([n, f]) => n !== 'botEmbed' && JSON.stringify(f).includes('bot-embed'));
        assert.deepStrictEqual(everywhere, [], 'no other feature pulls bot-embed.js in');
        const index = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
        assert.ok(!index.includes('bot-embed'), 'the shell does not load it');
        const frag = fs.readFileSync(path.join(__dirname, '..', 'public', 'fragments', 'channel.html'), 'utf8');
        assert.match(frag, /<section id="ch-bot-section"[^>]*\bhidden\b[^>]*>/);
        assert.match(frag, /<div id="ch-bot-container"><\/div>/);
        assert.ok(!/<iframe/i.test(frag), 'no iframe in the markup');
        const app = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'app-channel.js'), 'utf8');
        assert.strictEqual((app.match(/_applyBotEmbed\(/g) || []).length, 4, 'defined once, called for the channel, after binding, and on switching to a stream with another robot (12-12)');
        assert.ok(app.includes('_applyBotEmbed(_botEmbedForLoad(data, liveStreams, managedStreamRef, preferredStreamId, username), username);'), 'the stream it plays picks the robot (12-12); offline, data.bot_embed');
        assert.ok(app.includes('onBound: (be) => _applyBotEmbed(be, username)'));
    });

    // ── (b) end to end through the real channel routes ──
    const db = require('../server/db/database');
    await db.initDb();
    const raw = db.getDb();
    const auth = require('../server/auth/auth');
    const signIn = async (req) => {
        const id = Number(req.headers['x-test-user'] || 0);
        const u = id ? await db.getUserById(id) : null;
        if (u) { req.user = u; req.authSource = 'network'; }
        return u;
    };
    auth.requireAuth = async (req, res, next) => ((await signIn(req)) ? next() : res.status(401).json({ error: 'Authentication required' }));
    auth.optionalAuth = async (req, res, next) => { await signIn(req); next(); };
    await raw.prepare(`INSERT INTO users (id, username, display_name, email, password_hash, role) OVERRIDING SYSTEM VALUE VALUES (1, 'rover', 'rover', 'rover@x', 'x', 'streamer')`).run();
    await db.ensureChannel(1);
    const chan = await db.getChannelByUserId(1);
    const moderation = require('../server/chat/moderation-client');
    moderation.getChannelModeration = async () => ({ settings: {}, moderator_ids: [] });
    // The owner runs every robot here: whether they may bind one is bot-embed-binding.test.js's.
    require('../server/bot/may-bind').refusal = async () => null;

    const express = require('express');
    const app = express();
    app.use(express.json());
    app.use('/api/streams', require('../server/bot/routes'));
    app.use('/api/streams', require('../server/streaming/routes'));
    const server = http.createServer(app).listen(0, '127.0.0.1');
    if (!server.listening) await new Promise((r) => server.once('listening', r));
    const call = (method, p, body, user = '1') => new Promise((resolve, reject) => {
        const data = body === undefined ? null : JSON.stringify(body);
        const headers = user ? { 'x-test-user': user } : {};
        if (data) { headers['content-type'] = 'application/json'; headers['content-length'] = Buffer.byteLength(data); }
        const req = http.request({ host: '127.0.0.1', port: server.address().port, method, path: p, headers }, (res) => {
            let text = '';
            res.on('data', (c) => { text += c; });
            res.on('end', () => { let json = null; try { json = JSON.parse(text); } catch { /* */ } resolve({ status: res.statusCode, body: json, text, headers: res.headers }); });
        });
        req.on('error', reject);
        if (data) req.write(data);
        req.end();
    });
    const channelGet = () => call('GET', '/api/streams/channel/rover?pollOnly=1');

    // The page side: _applyBotEmbed with a fake ov that records loads, and BotEmbed defined once "loaded".
    const page = () => {
        const dom = fakeDom();
        const loads = [];
        const env = { BotEmbed: undefined, _botEmbedStop: null, _botSetupStop: null, currentUser: null, api: async () => ({}), document: { getElementById: (id) => (id === 'ch-bot-container' ? dom.container : null) } };
        const disposers = [];
        env.window = { ov: true };
        env.ov = {
            gen: () => 1, isCurrent: () => true,
            scope: () => ({ onDispose: (f) => disposers.push(f) }),
            load: (name) => { loads.push(name); env.BotEmbed = BotEmbed; return Promise.resolve(); },
        };
        return { dom, loads, env, disposers };
    };
    // app-channel.js's _applyBotEmbed run on its own; `with` lets it see the fake document/ov/BotEmbed globals.
    const runApply = (p, botEmbed) => {
        const src = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'app-channel.js'), 'utf8');
        const fn = src.match(/\nfunction _applyBotEmbed\(botEmbed, username\) \{[\s\S]*?\n\}\n/)[0];
        // eslint-disable-next-line no-new-func
        new Function('env', 'botEmbed', `with (env) { ${fn}; _applyBotEmbed(botEmbed, 'rover'); }`)(p.env, botEmbed);
        return new Promise((r) => setImmediate(r));
    };

    try {
        await check('flag off: no bot_embed key, and the page loads nothing and adds no frame', async () => {
            await raw.prepare('UPDATE channels SET bot_robot_id = ? WHERE id = ?').run('rob_sim123', chan.id);
            const r = await channelGet();
            assert.strictEqual(r.status, 200, r.text.slice(0, 200));
            assert.ok(!('bot_embed' in r.body));
            const p = page();
            await runApply(p, r.body.bot_embed);
            assert.deepStrictEqual(p.loads, [], 'no request for bot-embed.js');
            assert.deepStrictEqual(p.dom.container.children, []);
            assert.strictEqual(p.dom.section.hidden, true);
            assert.strictEqual(p.dom.doc.created, 0);
        });

        process.env.LIVE_BOT_EMBED = '1';

        await check('flag on, unbound: the page still loads nothing', async () => {
            assert.strictEqual((await call('PUT', '/api/streams/channel/rover/bot', { robot_id: null })).status, 200);
            const r = await channelGet();
            assert.deepStrictEqual(r.body.bot_embed, { enabled: true, robot_id: null, url: null, controls_mode: 'panel' });
            const p = page();
            await runApply(p, r.body.bot_embed);
            assert.deepStrictEqual(p.loads, []);
            assert.strictEqual(p.dom.section.hidden, true);
        });

        await check('flag on, bound to a sim.rover robot: the channel page renders the Bot panel iframe', async () => {
            const put = await call('PUT', '/api/streams/channel/rover/bot', { robot_id: 'rob_sim123' });
            assert.strictEqual(put.status, 200, put.text);
            const r = await channelGet();
            assert.deepStrictEqual(r.body.bot_embed, SIM);
            const p = page();
            await runApply(p, r.body.bot_embed);
            assert.deepStrictEqual(p.loads, ['botEmbed']);
            assert.strictEqual(p.dom.container.children.length, 1, 'one frame');
            const frame = p.dom.container.children[0];
            assert.strictEqual(frame.tagName, 'IFRAME');
            assert.strictEqual(frame.getAttribute('src'), 'https://openvibe.bot/panel/rob_sim123/embed?mode=panel-tabbed&video=0', 'panel src: the panel without its feed (the Activity tab shows it, 12-05)');
            assert.strictEqual(frame.getAttribute('sandbox'), SANDBOX, 'sandbox');
            assert.strictEqual(p.dom.section.hidden, false, 'section shown');
            assert.strictEqual(p.disposers.length, 1, 'one disposer');
            p.disposers[0]();
            assert.deepStrictEqual(p.dom.container.children, [], 'leaving the route removes the frame');
            assert.strictEqual(p.dom.section.hidden, true);
        });

        // The dashboard's binding card (public/js/dashboard.js), run against the real routes through a fake api().
        const dash = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'dashboard.js'), 'utf8');
        const dashFns = ['loadBotEmbedSetting', 'saveBotEmbedSetting'].map((n) => {
            const m = dash.match(new RegExp(`\\nasync function ${n}\\(\\) \\{[\\s\\S]*?\\n\\}\\n`));
            assert.ok(m, `${n} is in dashboard.js`);
            return m[0];
        }).join('\n');
        const dashboard = () => {
            const els = {
                'dash-card-bot-embed': { style: { display: 'none' } },
                'dash-bot-robot-id': { value: '' },
                'dash-bot-robot-status': { textContent: '' },
            };
            const env = {
                currentUser: { id: 1, username: 'rover' },
                document: { getElementById: (id) => els[id] || null },
                api: async (p, opts = {}) => {
                    const r = await call(opts.method || 'GET', `/api${p}`, opts.body);
                    if (r.status >= 400) throw { status: r.status, message: (r.body && r.body.error) || 'Request failed' };
                    return r.body;
                },
            };
            // eslint-disable-next-line no-new-func
            const fns = new Function('env', `with (env) { ${dashFns}; return { loadBotEmbedSetting, saveBotEmbedSetting }; }`)(env);
            return { els, ...fns };
        };

        await check('dashboard: the binding card shows the bound id and saves, unbinds and reports server errors', async () => {
            const d = dashboard();
            await d.loadBotEmbedSetting();
            assert.strictEqual(d.els['dash-card-bot-embed'].style.display, '');
            assert.strictEqual(d.els['dash-bot-robot-id'].value, 'rob_sim123');
            d.els['dash-bot-robot-id'].value = 'not-a-robot';
            await d.saveBotEmbedSetting();
            assert.strictEqual(d.els['dash-bot-robot-status'].textContent, 'robot_id must be a Bot robot id (rob_…) or null');
            assert.strictEqual((await db.getChannelByUserId(1)).bot_robot_id, 'rob_sim123');
            d.els['dash-bot-robot-id'].value = '  ';
            await d.saveBotEmbedSetting();
            assert.strictEqual((await db.getChannelByUserId(1)).bot_robot_id, null, 'an empty id unbinds');
            d.els['dash-bot-robot-id'].value = ' rob_sim123 ';
            await d.saveBotEmbedSetting();
            assert.strictEqual((await db.getChannelByUserId(1)).bot_robot_id, 'rob_sim123');
            assert.strictEqual(d.els['dash-bot-robot-status'].textContent, 'Bound to rob_sim123');
        });

        await check('listen(): the panel\'s ticket request is answered to Bot\'s origin; refusals and strangers are not', async () => {
            const listeners = new Set();
            const win = { addEventListener: (t, f) => listeners.add(f), removeEventListener: (t, f) => listeners.delete(f) };
            const posted = [];
            const panel = { postMessage: (msg, origin) => posted.push([msg, origin]) };
            const frame = { contentWindow: panel };
            let answer = { ticket: 'T'.repeat(43) };
            let asked = 0;
            let refused = 0;
            const stop = BotEmbed.listen({ frame, botEmbed: SIM, win, requestTicket: async () => { asked++; return answer; }, onRefused: () => { refused++; } });
            const send = async (data, { origin = 'https://openvibe.bot', source = panel } = {}) => {
                for (const f of [...listeners]) await f({ data, origin, source });
            };
            await send({ type: 'ov-bot-ticket-request', robot_id: 'rob_sim123' }, { origin: 'https://evil.example' });
            await send({ type: 'ov-bot-ticket-request', robot_id: 'rob_sim123' }, { source: {} });
            await send({ type: 'ov-bot-ticket-request', robot_id: 'rob_other' });
            assert.strictEqual(asked, 0, 'another origin, another window or another robot is ignored');
            await send({ type: 'ov-bot-ticket-request', robot_id: 'rob_sim123' });
            assert.deepStrictEqual(posted.at(-1), [{ robot_id: 'rob_sim123', type: 'ov-bot-ticket', ticket: 'T'.repeat(43) }, 'https://openvibe.bot']);
            answer = { message: 'Sign in on OpenVibe.Live to drive the robot.' };
            await send({ type: 'ov-bot-ticket-request', robot_id: 'rob_sim123' });
            assert.deepStrictEqual(posted.at(-1)[0], { robot_id: 'rob_sim123', type: 'ov-bot-ticket-none', message: 'Sign in on OpenVibe.Live to drive the robot.' });
            await send({ type: 'ov-bot-embed-refused', robot_id: 'rob_sim123' }, { origin: 'https://evil.example' });
            assert.strictEqual(refused, 0);
            await send({ type: 'ov-bot-embed-refused', robot_id: 'rob_sim123' });
            assert.strictEqual(refused, 1);
            stop();
            assert.strictEqual(listeners.size, 0, 'stop() removes the listener');
            assert.strictEqual(typeof BotEmbed.listen({ frame, botEmbed: { url: 'javascript:alert(1)' }, win, requestTicket: async () => ({}) }), 'function');
            assert.strictEqual(listeners.size, 0, 'nothing listens for a url it would not frame');
        });

        await check('listen(): the page\'s theme tokens go to the frame on load and again when the theme changes', async () => {
            const frameListeners = new Map();
            const winListeners = new Map();
            const add = (map) => (t, f) => { if (!map.has(t)) map.set(t, new Set()); map.get(t).add(f); };
            const del = (map) => (t, f) => { if (map.has(t)) map.get(t).delete(f); };
            const theme = {
                '--bg-primary': '#f0f5ff', '--bg-card': '#f5f8ff', '--text-primary': '#1a2040', '--text-secondary': '#4a5070',
                '--accent': '#245dd5', '--accent-strong': '#2563eb', '--on-accent-strong': '#ffffff', '--border': '#d0d8ea', '--color-scheme': 'light',
            };
            const win = {
                document: { documentElement: { getAttribute: () => 'light' } },
                getComputedStyle: () => ({ getPropertyValue: (name) => theme[name] || '' }),
                matchMedia: () => ({ matches: true }),
                addEventListener: add(winListeners), removeEventListener: del(winListeners),
            };
            const posted = [];
            const panel = { postMessage: (msg, origin) => posted.push([msg, origin]) };
            const frame = { contentWindow: panel, addEventListener: add(frameListeners), removeEventListener: del(frameListeners) };
            const stop = BotEmbed.listen({ frame, botEmbed: SIM, win, requestTicket: async () => ({}) });
            const sent = () => posted.at(-1);
            assert.strictEqual(sent()[0].type, 'ov-bot-theme');
            assert.strictEqual(sent()[0].robot_id, 'rob_sim123');
            assert.deepStrictEqual(sent()[0].tokens, theme, 'every token the page shows');
            assert.strictEqual(sent()[1], 'https://openvibe.bot', 'only to Bot\'s origin');
            theme['--bg-primary'] = '#0a0f1c'; theme['--color-scheme'] = 'dark';
            for (const f of [...winListeners.get('ov:theme')]) f();
            assert.strictEqual(sent()[0].tokens['--bg-primary'], '#0a0f1c', 'a theme change goes again');
            assert.strictEqual(sent()[0].tokens['--color-scheme'], 'dark');
            theme['--accent'] = '#ff006e';
            for (const f of [...winListeners.get('ov:display')]) f();
            assert.strictEqual(sent()[0].tokens['--accent'], '#ff006e', 'a display change repaints and is sent too');
            for (const f of [...frameListeners.get('load')]) f();
            assert.strictEqual(posted.filter(([m]) => m.type === 'ov-bot-theme').length, 4, 'the frame load sends it again');
            stop();
            assert.ok(!winListeners.get('ov:theme').size && !winListeners.get('ov:display').size && !frameListeners.get('load').size, 'stop() removes them');
        });

        await check('listen(): an overlay fills the player, clips to its controls, and reports more/blur to the page', async () => {
            const listeners = new Set();
            const win = { addEventListener: (t, f) => listeners.add(f), removeEventListener: (t, f) => listeners.delete(f) };
            let opened = 0;
            let focused = 0;
            let sized = null;
            const panel = { postMessage: () => {} };
            const frame = { contentWindow: panel, style: {}, closest: () => null };
            const stop = BotEmbed.listen({ frame, botEmbed: SIM, win, requestTicket: async () => ({}),
                onOpenPanel: () => { opened++; }, onFocusPlayer: () => { focused++; }, onSize: (d) => { sized = d; } });
            const send = async (data) => { for (const f of [...listeners]) await f({ data, origin: 'https://openvibe.bot', source: panel }); };
            await send({ type: 'ov-bot-size', robot_id: 'rob_sim123', mode: 'overlay', height: 390, minWidth: 280, minHeight: 196,
                hit: [{ x: 16, y: 238, w: 132, h: 132 }, { x: 330, y: 238, w: 44, h: 132 }] });
            assert.strictEqual(frame.style.clipPath, 'path("M16 238 H148 V370 H16 Z M330 238 H374 V370 H330 Z")');
            assert.strictEqual(frame.style.height, undefined, 'the overlay fills its slot; it is not a card to resize');
            assert.strictEqual(sized && sized.mode, 'overlay');
            await send({ type: 'ov-bot-size', robot_id: 'rob_sim123', mode: 'overlay', height: 390, hit: [] });
            assert.strictEqual(frame.style.clipPath, 'path("M0 0 Z")', 'no boxes: nothing to press, so the frame keeps a zero-area clip instead of swallowing the video');
            await send({ type: 'ov-bot-size', robot_id: 'rob_sim123', mode: 'panel', height: 500 });
            assert.strictEqual(frame.style.clipPath, '', 'the full panel is a normal card again');
            await send({ type: 'ov-bot-open-panel', robot_id: 'rob_sim123' });
            await send({ type: 'ov-bot-blur-controls', robot_id: 'rob_sim123' });
            assert.deepStrictEqual([opened, focused], [1, 1], 'more asks for the full panel; Escape gives the player focus');
            stop();
        });

        await check('listen(): the stream\'s own shape goes to the frame (the stage\'s taps land on any shape of video)', async () => {
            const listeners = new Set();
            const timers = [];
            const win = { addEventListener: (t, f) => listeners.add(f), removeEventListener: (t, f) => listeners.delete(f), setInterval: (f) => { timers.push(f); return 1; }, clearInterval: () => {} };
            const sent = [];
            const panel = { postMessage: (m, origin) => sent.push([m, origin]) };
            const videoHandlers = {};
            const video = { videoWidth: 0, videoHeight: 0, addEventListener: (t, f) => { videoHandlers[t] = f; }, removeEventListener: () => {} };
            const frame = { contentWindow: panel, style: {}, closest: () => null, addEventListener: () => {}, removeEventListener: () => {} };
            const stop = BotEmbed.listen({ frame, botEmbed: SIM, win, requestTicket: async () => ({}), video: () => video });
            assert.strictEqual(sent.filter(([m]) => m.type === 'ov-bot-video').length, 0, 'no size before the video has one');
            video.videoWidth = 1440; video.videoHeight = 1080;
            videoHandlers.loadedmetadata();
            const shape = sent.filter(([m]) => m.type === 'ov-bot-video');
            assert.deepStrictEqual(shape.map(([m, o]) => [m.width, m.height, m.robot_id, o]), [[1440, 1080, 'rob_sim123', 'https://openvibe.bot']]);
            timers[0]();
            assert.strictEqual(sent.filter(([m]) => m.type === 'ov-bot-video').length, 1, 'the same size is not sent again');
            stop();
        });

        await check('drawnRect: the picture as drawn in the frame, by its object-fit (Maticus, 12-12: gaps at the sides and foot on a PC)', async () => {
            const R = (left, top, width, height) => ({ left, top, width, height });
            // A 16:9 stream in a 1280x800 box: contain letterboxes top and bottom.
            assert.deepStrictEqual(BotEmbed.drawnRect(R(0, 0, 1280, 800), R(0, 0, 1280, 800), 1920, 1080, 'contain'), { x: 0, y: 40, w: 1280, h: 720 });
            // A 4:3 phone stream in a 16:9 player: pillarboxed at the sides.
            assert.deepStrictEqual(BotEmbed.drawnRect(R(0, 0, 1280, 720), R(0, 0, 1280, 720), 1440, 1080, 'contain'), { x: 160, y: 0, w: 960, h: 720 });
            // cover: the picture fills the box (its overflow is cropped), so the play area is the box.
            assert.deepStrictEqual(BotEmbed.drawnRect(R(0, 0, 390, 219), R(0, 0, 390, 219), 1080, 1920, 'cover'), { x: 0, y: 0, w: 390, h: 219 });
            // In the frame's own coordinates, clipped to it.
            assert.deepStrictEqual(BotEmbed.drawnRect(R(100, 50, 1280, 720), R(100, 50, 1280, 700), 1920, 1080, 'contain'), { x: 0, y: 0, w: 1280, h: 700 });
            assert.strictEqual(BotEmbed.drawnRect(R(0, 0, 0, 0), R(0, 0, 10, 10), 1920, 1080, 'contain'), null, 'nothing to measure');
            // The message carries it when the page can measure.
            const sent = [];
            const panel = { postMessage: (m, origin) => sent.push([m, origin]) };
            const frame = { contentWindow: panel, style: {}, closest: () => null, addEventListener: () => {}, removeEventListener: () => {}, getBoundingClientRect: () => R(0, 0, 1280, 800) };
            const video = { videoWidth: 1920, videoHeight: 1080, addEventListener: () => {}, removeEventListener: () => {}, getBoundingClientRect: () => R(0, 0, 1280, 800) };
            const win = { addEventListener: () => {}, removeEventListener: () => {}, setInterval: () => 1, clearInterval: () => {}, getComputedStyle: () => ({ objectFit: 'contain' }) };
            const stop = BotEmbed.listen({ frame, botEmbed: SIM, win, requestTicket: async () => ({}), video: () => video });
            const shape = sent.filter(([m]) => m.type === 'ov-bot-video').pop();
            assert.ok(shape, 'a shape was sent');
            assert.strictEqual(JSON.stringify(shape[0].rect), JSON.stringify({ x: 0, y: 40, w: 1280, h: 720 }));
            stop();
        });

        await check('drawnRect: portrait streams at 390 px, object-fit none and scale-down, and object-position (plan 84, 12-22)', async () => {
            const R = (left, top, width, height) => ({ left, top, width, height });
            const at = (w, h, natW, natH, fit, pos) => BotEmbed.drawnRect(R(0, 0, w, h), R(0, 0, w, h), natW, natH, fit, pos);
            // A portrait phone stream in the 390 px phone player: a slim column in the middle, the stage plays on it alone.
            assert.deepStrictEqual(at(390, 219, 1080, 1920, 'contain'), { x: 133, y: 0, w: 123, h: 219 });
            assert.deepStrictEqual(at(390, 219, 1080, 1920, 'contain', '0% 50%'), { x: 0, y: 0, w: 123, h: 219 }, 'pinned left');
            assert.deepStrictEqual(at(390, 693, 1080, 1920, 'contain'), { x: 0, y: 0, w: 390, h: 693 }, 'a portrait player fits it');
            // scale-down: shrinks like contain, never grows past the stream's own pixels.
            assert.deepStrictEqual(at(390, 219, 640, 360, 'scale-down'), { x: 0, y: 0, w: 389, h: 219 });
            assert.deepStrictEqual(at(1280, 720, 640, 360, 'scale-down'), { x: 320, y: 180, w: 640, h: 360 });
            // none: the stream's own pixels, placed by object-position; what overflows is cut by the video's box.
            assert.deepStrictEqual(at(1280, 720, 1920, 1080, 'none'), { x: 0, y: 0, w: 1280, h: 720 });
            assert.deepStrictEqual(at(1280, 720, 640, 360, 'none', 'left top'), { x: 0, y: 0, w: 640, h: 360 });
            assert.deepStrictEqual(at(1280, 720, 640, 360, 'none', 'right 10px bottom 20px'), { x: 630, y: 340, w: 640, h: 360 });
            assert.deepStrictEqual(at(1280, 720, 640, 360, 'none', 'top 20px left'), { x: 0, y: 20, w: 640, h: 360 });
            // object-position on contain: percentages, one keyword, one length; calc() falls back to the centre.
            assert.deepStrictEqual(at(1280, 720, 1440, 1080, 'contain', '100% 50%'), { x: 320, y: 0, w: 960, h: 720 });
            assert.deepStrictEqual(at(1280, 720, 1440, 1080, 'contain', '40px'), { x: 40, y: 0, w: 960, h: 720 });
            assert.deepStrictEqual(at(1280, 720, 1440, 1080, 'contain', 'bottom'), { x: 160, y: 0, w: 960, h: 720 });
            assert.deepStrictEqual(at(1280, 720, 1440, 1080, 'contain', 'calc(1em + 10%) 0%'), { x: 160, y: 0, w: 960, h: 720 }, 'a calc() it cannot read: centred');
            // cover still fills the box wherever it is pinned.
            assert.deepStrictEqual(at(1280, 720, 1920, 1080, 'cover', '0% 0%'), { x: 0, y: 0, w: 1280, h: 720 });
        });

        await check('drawnRect: object-position as Chrome computes it, edge offsets turned to calc() (plan 84, 12-22)', async () => {
            const R = (left, top, width, height) => ({ left, top, width, height });
            const at = (w, h, natW, natH, fit, pos) => BotEmbed.drawnRect(R(0, 0, w, h), R(0, 0, w, h), natW, natH, fit, pos);
            // `right 10px bottom 20px` reaches getComputedStyle() as this in Chrome 159: the picture sits 10 px from the right.
            assert.deepStrictEqual(at(1280, 720, 640, 360, 'none', 'calc(100% - 10px) calc(100% - 20px)'), { x: 630, y: 340, w: 640, h: 360 });
            assert.deepStrictEqual(at(1280, 720, 1440, 1080, 'contain', 'calc(10% + 5px) 0%'), { x: 37, y: 0, w: 960, h: 720 });
            // `right -10px bottom 0`, `calc(-5px - 10%)` and `right 10.5px top 3%`, each as Chrome computes it.
            assert.deepStrictEqual(at(1280, 720, 640, 360, 'none', 'calc(100% + 10px) 100%'), { x: 650, y: 360, w: 630, h: 360 });
            assert.deepStrictEqual(at(1280, 720, 640, 360, 'none', 'calc(-10% - 5px) 0px'), { x: 0, y: 0, w: 571, h: 360 });
            assert.deepStrictEqual(at(1280, 720, 640, 360, 'none', 'calc(100% - 10.5px) 3%'), { x: 630, y: 11, w: 640, h: 360 });
            assert.deepStrictEqual(at(1280, 720, 640, 360, 'none', 'calc(1e-07% + 100px) 0px'), { x: 100, y: 0, w: 640, h: 360 });
            // cover that fits exactly, moved 10 px left by a calc(): the box's last 10 px are bare.
            assert.deepStrictEqual(at(1280, 720, 1920, 1080, 'cover', 'calc(100% - 10px) 50%'), { x: 0, y: 0, w: 1270, h: 720 });
            // Unbalanced or unknown: the centre.
            assert.deepStrictEqual(at(1280, 720, 640, 360, 'none', 'calc(100% - 10px 50%'), { x: 320, y: 180, w: 640, h: 360 });
            assert.deepStrictEqual(at(1280, 720, 640, 360, 'none', 'calc(100% 10px) 50%'), { x: 320, y: 180, w: 640, h: 360 });
        });

        await check('listen(): a 1280 px window made smaller sends the portrait picture\'s new rect at once, by its object-position (plan 84, 12-22)', async () => {
            const R = (left, top, width, height) => ({ left, top, width, height });
            const winHandlers = {};
            const win = {
                addEventListener: (t, f) => { winHandlers[t] = f; }, removeEventListener: () => {}, setInterval: () => 1, clearInterval: () => {},
                getComputedStyle: () => ({ objectFit: 'contain', objectPosition: 'left top' }),
            };
            const sent = [];
            const panel = { postMessage: (m, origin) => sent.push([m, origin]) };
            let box = R(0, 0, 1280, 720);
            const frame = { contentWindow: panel, style: {}, closest: () => null, addEventListener: () => {}, removeEventListener: () => {}, getBoundingClientRect: () => box };
            const video = { videoWidth: 1080, videoHeight: 1920, addEventListener: () => {}, removeEventListener: () => {}, getBoundingClientRect: () => box };
            const stop = BotEmbed.listen({ frame, botEmbed: SIM, win, requestTicket: async () => ({}), video: () => video });
            const rects = () => sent.filter(([m]) => m.type === 'ov-bot-video').map(([m]) => JSON.stringify(m.rect));
            assert.deepStrictEqual(rects(), [JSON.stringify({ x: 0, y: 0, w: 405, h: 720 })]);
            box = R(0, 0, 1000, 563);
            winHandlers.resize();
            assert.deepStrictEqual(rects().slice(1), [JSON.stringify({ x: 0, y: 0, w: 317, h: 563 })], 'the new size, pinned to the corner');
            winHandlers.resize();
            assert.strictEqual(rects().length, 2, 'the same rect is not sent again');
            stop();
        });

        await check('listen(): a JSMPEG stream\'s live canvas is placed by its own object-fit and object-position (plan 84, 12-23)', async () => {
            const R = (left, top, width, height) => ({ left, top, width, height });
            const box = R(0, 0, 1280, 720);
            const win = {
                addEventListener: () => {}, removeEventListener: () => {}, setInterval: () => 1, clearInterval: () => {},
                getComputedStyle: (el) => (el.id === 'video-canvas' ? { objectFit: 'none', objectPosition: 'calc(100% - 10px) calc(100% - 20px)' } : { objectFit: 'contain', objectPosition: '50% 50%' }),
            };
            const sent = [];
            const frame = { contentWindow: { postMessage: (m, origin) => sent.push([m, origin]) }, style: {}, closest: () => null, addEventListener: () => {}, removeEventListener: () => {}, getBoundingClientRect: () => box };
            const video = { id: 'video-element', videoWidth: 0, videoHeight: 0, style: { display: 'none' }, addEventListener: () => {}, removeEventListener: () => {}, getBoundingClientRect: () => R(0, 0, 0, 0) };
            const canvas = { id: 'video-canvas', width: 640, height: 360, style: { display: 'block' }, hasAttribute: (n) => n === 'width' || n === 'height', addEventListener: () => {}, removeEventListener: () => {}, getBoundingClientRect: () => box };
            const stop = BotEmbed.listen({ frame, botEmbed: SIM, win, requestTicket: async () => ({}), video: () => video, canvas: () => canvas });
            const shapes = sent.filter(([m]) => m.type === 'ov-bot-video').map(([m]) => ({ width: m.width, height: m.height, rect: m.rect }));
            assert.deepStrictEqual(shapes, [{ width: 640, height: 360, rect: { x: 630, y: 340, w: 640, h: 360 } }], 'the canvas pinned 10 px from the right, 20 px from the bottom');
            stop();
        });

        await check('listen(): the stage hears how much of its foot the player\'s controls cover, again when it changes (Maticus, 12-12)', async () => {
            const timers = [];
            const win = { addEventListener: () => {}, removeEventListener: () => {}, setInterval: (f) => { timers.push(f); return 1; }, clearInterval: () => {} };
            const sent = [];
            const panel = { postMessage: (m, origin) => sent.push([m, origin]) };
            const frame = { contentWindow: panel, style: {}, closest: () => null, addEventListener: () => {}, removeEventListener: () => {} };
            let bar = 48;
            const stop = BotEmbed.listen({ frame, botEmbed: SIM, win, requestTicket: async () => ({}), safeBottom: () => bar });
            const safe = () => sent.filter(([m]) => m.type === 'ov-bot-safe').map(([m, o]) => [m.bottom, m.robot_id, o]);
            assert.deepStrictEqual(safe(), [[48, 'rob_sim123', 'https://openvibe.bot']], 'said at once, with the robot, to Bot only');
            timers[0]();
            assert.strictEqual(safe().length, 1, 'the same height is not sent again');
            bar = 0; timers[0]();
            assert.deepStrictEqual(safe().pop(), [0, 'rob_sim123', 'https://openvibe.bot'], 'a change is sent');
            stop();
            const page = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'app-channel.js'), 'utf8');
            assert.match(page, /safeBottom: \(\) => \{\n\s+if \(!slot \|\| !slot\.classList \|\| !slot\.classList\.contains\('is-stage-game'\)/, 'only while a game reaches under the bar');
        });

        await check('listen(): a panel whose stage has a game tells the page (it plays over the video); another robot\'s does not', async () => {
            const listeners = new Set();
            const win = { addEventListener: (t, f) => listeners.add(f), removeEventListener: (t, f) => listeners.delete(f) };
            const panel = { postMessage: () => {} };
            const frame = { contentWindow: panel, style: {}, closest: () => null };
            const told = [];
            const stop = BotEmbed.listen({ frame, botEmbed: SIM, win, requestTicket: async () => ({}), onStage: (d) => told.push(d) });
            const send = async (data, origin = 'https://openvibe.bot') => { await Promise.all([...listeners].map((f) => f({ data, origin, source: panel }))); };
            await send({ type: 'ov-bot-stage', robot_id: 'rob_other', game: true });
            await send({ type: 'ov-bot-stage', robot_id: 'rob_sim123', game: true }, 'https://evil.example');
            await send({ type: 'ov-bot-stage', robot_id: 'rob_sim123', game: true });
            assert.deepStrictEqual(told, [{ game: true }]);
            stop();
            // Its chips faded while its player sits still (12-12): the page hears it, for this robot only.
            const idle = [];
            const stop2 = BotEmbed.listen({ frame, botEmbed: SIM, win, requestTicket: async () => ({}), onIdle: (on) => idle.push(on) });
            await send({ type: 'ov-bot-idle', robot_id: 'rob_other', idle: true });
            await send({ type: 'ov-bot-idle', robot_id: 'rob_sim123', idle: true }, 'https://evil.example');
            await send({ type: 'ov-bot-idle', robot_id: 'rob_sim123', idle: true });
            await send({ type: 'ov-bot-idle', robot_id: 'rob_sim123', idle: false });
            assert.deepStrictEqual(idle, [true, false]);
            stop2();
            const page = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'app-channel.js'), 'utf8');
            assert.match(page, /if \(!stored && mode === 'panel' && _applyBotEmbed\.stageGame === robotId\) mode = 'overlay';/, 'over the video for a viewer who has not chosen');
            // A game is drawn to the video's bottom edge: its layer reaches it (under the player's bar), and only its.
            assert.match(page, /slot\.classList\.add\('is-stage-game'\)/);
            assert.match(page, /_applyBotEmbed\.stageGame !== robotId\) slot\.classList\.remove\('is-stage-game'\)/);
            const css = fs.readFileSync(path.join(__dirname, '..', 'public', 'css', 'features', 'channel.css'), 'utf8');
            assert.match(css, /\.ch-bot-overlay-slot\.is-stage-game \{ bottom: 0; \}/);
            assert.match(css, /#video-container\.is-stage-idle \.video-overlay, #video-container\.is-stage-idle:hover \.video-overlay \{ opacity: 0; pointer-events: none; \}/, 'the bar fades with the stage and lets presses through');
            assert.match(page, /v\.classList\.toggle\('is-stage-idle', !!on && _applyBotEmbed\.mode === 'overlay'\)/);
            assert.match(css, /\.ch-bot-overlay-slot \{[^}]*z-index: 4/, 'below the player\'s bar (5), which keeps its presses');
        });

        await check('listen(): the stage\'s Viewer Deck gets this page\'s deck and its changes; its presses come back here, checked and paced', async () => {
            const on = new Map();
            const win = {
                addEventListener: (t, f) => { if (!on.has(t)) on.set(t, new Set()); on.get(t).add(f); },
                removeEventListener: (t, f) => { if (on.has(t)) on.get(t).delete(f); },
            };
            const fire = async (t, ev) => { await Promise.all([...(on.get(t) || [])].map((f) => f(ev))); };
            const sent = [];
            const panel = { postMessage: (m, origin) => sent.push([m, origin]) };
            const frame = { contentWindow: panel, style: {}, closest: () => null };
            let snap = { title: "sky's deck", live: true, enabled: true, items: [{ id: 'el_hello', label: 'Say hi', meta: '10 points', disabled: false, busy: false, note: '' }] };
            const pressed = [];
            win.OVViewerDeck = { snapshot: () => snap, press: (id) => pressed.push(id) };
            const stop = BotEmbed.listen({ frame, botEmbed: SIM, win, requestTicket: async () => ({}) });
            const send = (data, origin = 'https://openvibe.bot') => fire('message', { data, origin, source: panel });
            const decks = () => sent.filter(([m]) => m.type === 'ov-bot-deck');
            await fire('ov-viewer-deck', {});
            assert.strictEqual(decks().length, 0, 'nothing until the frame asks');
            await send({ type: 'ov-bot-deck-want', robot_id: 'rob_sim123' }, 'https://evil.example');
            assert.strictEqual(decks().length, 0, 'never to another site');
            await send({ type: 'ov-bot-deck-want', robot_id: 'rob_sim123' });
            assert.deepStrictEqual(decks().map(([m, o]) => [m.robot_id, m.deck.items[0].label, o]), [['rob_sim123', 'Say hi', 'https://openvibe.bot']]);
            await fire('ov-viewer-deck', {});
            assert.strictEqual(decks().length, 1, 'the same deck is not sent twice');
            snap = { ...snap, items: [{ ...snap.items[0], disabled: true, meta: 'on cooldown 0:30' }] };
            await fire('ov-viewer-deck', {});
            assert.strictEqual(decks().length, 2);
            assert.strictEqual(decks()[1][0].deck.items[0].meta, 'on cooldown 0:30');
            await send({ type: 'ov-bot-deck-press', robot_id: 'rob_sim123', id: 'el_hello' });
            await send({ type: 'ov-bot-deck-press', robot_id: 'rob_sim123', id: 'el_hello' });
            await send({ type: 'ov-bot-deck-press', robot_id: 'rob_sim123', id: '"><img src=x>' });
            await send({ type: 'ov-bot-deck-press', robot_id: 'rob_other', id: 'el_hello' });
            assert.deepStrictEqual(pressed, ['el_hello'], 'one press, then paced; never a strange id or another robot\'s');
            stop();
            assert.strictEqual((on.get('ov-viewer-deck') || new Set()).size, 0, 'stop() lets go of the deck');
            // The deck under the stream and the stage's say the same words (one itemView), and a cooldown counts down.
            const deck = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'viewer-deck.js'), 'utf8');
            assert.match(deck, /window\.OVViewerDeck = \{ snapshot: snapshot,/);
            assert.match(deck, /var left = state\.cooldowns\[el\.id\] \? Math\.max\(0, state\.cooldowns\[el\.id\] - Date\.now\(\)\) : 0;/, 'a cooldown is a moment: what is left of it is shown');
        });

        await check('listen(): the panel\'s height sets the frame between 160 and 720 px, and only from its own frame', async () => {
            const listeners = new Set();
            const win = { addEventListener: (t, f) => listeners.add(f), removeEventListener: (t, f) => listeners.delete(f) };
            const card = { style: {} };
            const panel = { postMessage: () => {} };
            const frame = { contentWindow: panel, style: {}, closest: (sel) => (sel === '#ch-bot-container' ? card : null) };
            const stop = BotEmbed.listen({ frame, botEmbed: SIM, win, requestTicket: async () => ({}) });
            const send = async (data, { origin = 'https://openvibe.bot', source = panel } = {}) => {
                for (const f of [...listeners]) await f({ data, origin, source });
            };
            await send({ type: 'ov-bot-size', robot_id: 'rob_sim123', height: 4000 });
            assert.deepStrictEqual([card.style.height, card.style.resize], ['720px', 'none'], 'a tall panel is capped, and the card stops being hand-resized');
            assert.strictEqual(frame.style.height, '100%', 'the frame fills the card');
            await send({ type: 'ov-bot-size', robot_id: 'rob_sim123', height: 20 });
            assert.strictEqual(card.style.height, '160px', 'a short panel keeps the controls reachable');
            await send({ type: 'ov-bot-size', robot_id: 'rob_sim123', height: 340 });
            assert.strictEqual(card.style.height, '340px');
            await send({ type: 'ov-bot-size', robot_id: 'rob_sim123', height: 340.6 });
            assert.strictEqual(card.style.height, '341px', 'rounded to a whole pixel');
            for (const bad of [0, -5, NaN, Infinity, 'tall', null]) {
                await send({ type: 'ov-bot-size', robot_id: 'rob_sim123', height: bad });
                assert.strictEqual(card.style.height, '341px', `a non-height (${String(bad)}) changes nothing`);
            }
            await send({ type: 'ov-bot-size', robot_id: 'rob_other', height: 500 });
            await send({ type: 'ov-bot-size', robot_id: 'rob_sim123', height: 500 }, { origin: 'https://evil.example' });
            await send({ type: 'ov-bot-size', robot_id: 'rob_sim123', height: 500 }, { source: {} });
            assert.strictEqual(card.style.height, '341px', 'another robot, origin or window cannot size it');
            await send({ type: 'ov-bot-size', height: 300 }, {});
            assert.strictEqual(card.style.height, '300px', 'the size needs no robot id (the origin and window are checked)');
            stop();
            assert.strictEqual(listeners.size, 0);
        });

        await check('listen(): while the panel drives, the keys it names and the gamepad go to it; never typing, never after', async () => {
            const on = {};
            const add = (t, f) => { (on[t] = on[t] || new Set()).add(f); };
            const del = (t, f) => { if (on[t]) on[t].delete(f); };
            let rafs = [];
            let pads = [];
            const doc = { hidden: false, hasFocus: () => true, addEventListener: add, removeEventListener: del };
            const win = { addEventListener: add, removeEventListener: del, document: doc, navigator: { getGamepads: () => pads },
                requestAnimationFrame: (f) => { rafs.push(f); return rafs.length; }, cancelAnimationFrame: () => { rafs = []; } };
            const posted = [];
            const panel = { postMessage: (msg) => posted.push(msg) };
            const stop = BotEmbed.listen({ frame: { contentWindow: panel }, botEmbed: SIM, win, requestTicket: async () => ({}) });
            const msg = async (data, origin = 'https://openvibe.bot') => { for (const f of [...(on.message || [])]) await f({ data, origin, source: panel }); };
            const key = (type, code, extra = {}) => {
                const e = { code, key: extra.key || code, target: extra.target || { tagName: 'BODY' }, prevented: false, stopped: false,
                    preventDefault() { this.prevented = true; }, stopPropagation() { this.stopped = true; }, ...extra };
                for (const f of [...(on[type] || [])]) f(e);
                return e;
            };
            assert.ok(!(on.keydown && on.keydown.size), 'nothing listens to keys before the panel drives');
            await msg({ type: 'ov-bot-controls', robot_id: 'rob_sim123', active: true, keys: ['KeyW', 'KeyA', 'Space', 'f'], pad: true }, 'https://evil.example');
            assert.ok(!(on.keydown && on.keydown.size), 'only Bot\'s origin turns it on');
            await msg({ type: 'ov-bot-controls', robot_id: 'rob_sim123', active: true, keys: ['KeyW', 'KeyA', 'Space', 'f'], pad: true });
            const w = key('keydown', 'KeyW', { key: 'w' });
            assert.ok(w.prevented && w.stopped, 'a key it takes is kept from the player');
            assert.deepStrictEqual(posted.at(-1), { robot_id: 'rob_sim123', type: 'ov-bot-key', code: 'KeyW', key: 'w', down: true, repeat: false });
            const n = posted.length;
            const chat = key('keydown', 'KeyA', { key: 'a', target: { tagName: 'TEXTAREA' } });
            key('keydown', 'KeyA', { key: 'a', target: { tagName: 'DIV', isContentEditable: true } });
            key('keydown', 'KeyA', { key: 'a', ctrlKey: true });
            const other = key('keydown', 'KeyM', { key: 'm' });
            assert.strictEqual(posted.length, n, 'never typing, never with a modifier, never a key it did not name');
            assert.ok(!chat.prevented && !other.prevented, 'and those keys stay the page\'s');
            key('keydown', 'KeyF', { key: 'F' });
            assert.deepStrictEqual([posted.at(-1).code, posted.at(-1).down], ['KeyF', true], 'a button key matches by its letter');
            key('keyup', 'KeyW', { key: 'w' });
            assert.deepStrictEqual([posted.at(-1).code, posted.at(-1).down], ['KeyW', false]);
            for (const f of [...on.blur]) f();
            assert.deepStrictEqual([posted.at(-1).code, posted.at(-1).down], ['KeyF', false], 'leaving the window lets go of what is held');
            // The gamepad: its state goes to the panel while this window is in front.
            pads = [{ connected: true, axes: [0, -1, 0.1234, 0], buttons: [{ pressed: true }, { pressed: false }] }];
            for (const f of [...on.gamepadconnected]) f();
            assert.strictEqual(rafs.length, 1, 'polling starts');
            rafs.shift()();
            assert.deepStrictEqual(posted.at(-1), { robot_id: 'rob_sim123', type: 'ov-bot-pad', id: '', mapping: '', axes: [0, -1, 0.123, 0], buttons: [true, false] });
            // Another state for a key it did not name changes nothing; a narrower list lets go of a key no longer named.
            key('keydown', 'KeyA', { key: 'a' });
            await msg({ type: 'ov-bot-controls', robot_id: 'rob_sim123', active: true, keys: ['KeyW'], pad: false });
            assert.deepStrictEqual([posted.at(-1).code, posted.at(-1).down], ['KeyA', false]);
            // The drive ends: what is held goes up, and nothing listens any more.
            key('keydown', 'KeyW', { key: 'w' });
            await msg({ type: 'ov-bot-controls', robot_id: 'rob_sim123', active: false, keys: [] });
            assert.deepStrictEqual([posted.at(-1).code, posted.at(-1).down], ['KeyW', false]);
            assert.ok(!on.keydown.size && !on.keyup.size && !on.blur.size && !on.gamepadconnected.size && !on.visibilitychange.size);
            assert.ok(!key('keydown', 'KeyW').prevented, 'the player has its keys back');
            await msg({ type: 'ov-bot-controls', robot_id: 'rob_sim123', active: true, keys: ['KeyW'] });
            stop();
            assert.ok(!on.keydown.size && !on.message.size, 'stop() removes every listener');
        });

        await check('POST …/bot/ticket: a Drive ticket from Bot as the viewer, for the channel\'s own robot only', async () => {
            const seen = [];
            let reply = { status: 200, body: { ticket: 'K'.repeat(43), robot_id: 'rob_sim123', role: 'queue', expires_in: 120 } };
            const stub = http.createServer((req, res) => {
                let body = '';
                req.on('data', (c) => { body += c; });
                req.on('end', () => {
                    res.setHeader('Content-Type', 'application/json');
                    if (req.url === '/oauth/token') return res.end(JSON.stringify({ access_token: 'live-bot-token', token_type: 'Bearer', expires_in: 300 }));
                    seen.push({ url: req.url, method: req.method, auth: req.headers.authorization, subject: req.headers['x-ov-subject'] });
                    res.statusCode = reply.status;
                    res.end(JSON.stringify(reply.body));
                });
            });
            await new Promise((r) => stub.listen(0, '127.0.0.1', r));
            const stubUrl = `http://127.0.0.1:${stub.address().port}`;
            const ENV = ['OV_OAUTH_CLIENT_SECRET', 'OV_NETWORK_INTERNAL_URL', 'LIVE_BOT_INTERNAL_URL'];
            const before = Object.fromEntries(ENV.map((k) => [k, process.env[k]]));
            Object.assign(process.env, { OV_OAUTH_CLIENT_SECRET: 'test-secret', OV_NETWORK_INTERNAL_URL: stubUrl, LIVE_BOT_INTERNAL_URL: stubUrl });
            const ticket = (body, user) => call('POST', '/api/streams/channel/rover/bot/ticket', body, user);
            try {
                delete process.env.LIVE_BOT_EMBED;
                assert.strictEqual((await ticket({ robot_id: 'rob_sim123' })).status, 404, 'flag off: no such route');
                process.env.LIVE_BOT_EMBED = '1';
                assert.strictEqual((await ticket({ robot_id: 'rob_sim123' }, null)).status, 401, 'signed in only');
                assert.strictEqual((await ticket({ robot_id: 'rob_other1' })).status, 404, 'not the channel\'s robot');
                assert.strictEqual((await ticket({ robot_id: 'rob_sim123' })).status, 409, 'no Network subject linked');
                await raw.prepare("INSERT INTO linked_accounts (user_id, service, service_user_id, subject_id) VALUES (1, 'network', '901', 'usr_01J9ZZZZZZZZZZZZZZZZZZZZZZ')").run();
                const ok = await ticket({ robot_id: 'rob_sim123' });
                assert.strictEqual(ok.status, 200, ok.text);
                assert.deepStrictEqual(ok.body, { ticket: 'K'.repeat(43), robot_id: 'rob_sim123', role: 'queue', expires_in: 120 });
                assert.strictEqual(ok.headers['cache-control'], 'no-store');
                assert.deepStrictEqual(seen.at(-1), { url: '/api/v1/robots/rob_sim123/control-ticket', method: 'POST', auth: 'Bearer live-bot-token', subject: 'usr_01J9ZZZZZZZZZZZZZZZZZZZZZZ' });
                reply = { status: 403, body: { code: 'bot.not_an_operator', detail: 'the owner decides who may drive this robot' } };
                const no = await ticket({ robot_id: 'rob_sim123' });
                assert.deepStrictEqual([no.status, no.body.code, no.body.error], [403, 'bot.not_an_operator', 'The robot\'s owner decides who may drive it.']);
                reply = { status: 503, body: {} };
                assert.strictEqual((await ticket({ robot_id: 'rob_sim123' })).status, 503, 'Bot down is said so');
            } finally {
                stub.close();
                await raw.prepare("DELETE FROM linked_accounts WHERE user_id = 1 AND service_user_id = '901'").run();
                for (const k of ENV) { if (before[k] === undefined) delete process.env[k]; else process.env[k] = before[k]; }
            }
        });

        await check('dashboard, flag off: the binding card stays hidden', async () => {
            delete process.env.LIVE_BOT_EMBED;
            const d = dashboard();
            await d.loadBotEmbedSetting();
            assert.strictEqual(d.els['dash-card-bot-embed'].style.display, 'none');
        });
    } finally {
        delete process.env.LIVE_BOT_EMBED;
        server.close();
    }

    if (failures) { console.log(`bot-embed-page: ${failures} failed`); process.exit(1); }
    console.log('bot-embed-page: all passed');
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
