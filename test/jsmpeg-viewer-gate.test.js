'use strict';
// A JSMPEG stream's picture, its relay's viewer socket (ws://<host>:<port>, the ports counting up in pairs from 9710),
// asks what every read of a stream by its number asks (streaming/stream-gate.js). On the real schema and the real relay:
//   - a named unlisted slot's picture opens with its name only (?slot=<name>), and to its streamer and staff; a listed
//     stream's opens as before; a port with no live stream behind it, or a lookup that fails, opens nothing;
//   - a viewer whose channel ended while it was being checked is not taken;
//   - the player (stream-player.js initJSMPEG) adds the name from the stream it was given.
//   node test/jsmpeg-viewer-gate.test.js
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const WebSocket = require('ws');

process.env.NODE_ENV = 'test';
console.warn = () => {};
const quiet = console.log;
console.log = (...a) => { if (!/^\[/.test(String(a[0]))) quiet(...a); };

const db = require('../server/db/database');
const { JSMPEGRelay } = require('../server/streaming/jsmpeg-relay');

/** 'opens' when the relay takes the viewer socket, else the HTTP status it answered. */
const watch = (port, query = '', cookie = '') => new Promise((resolve) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}${query}`, { headers: cookie ? { cookie } : {} });
    ws.on('open', () => { ws.close(); resolve('opens'); });
    ws.on('unexpected-response', (req, res) => { resolve(res.statusCode); req.destroy(); });
    ws.on('error', (e) => resolve(e.code || e.message));
});

(async () => {
    await db.initDb();
    const auth = require('../server/auth/auth');
    const run = Date.now().toString(36).slice(-6);   // the test database may outlive a run: its own names
    const mk = async (username, role = 'user') => {
        await db.createUser({ username, email: `${username}@x`, password_hash: 'x', display_name: username, stream_key: `${username}${run}`.padEnd(32, '0') });
        const u = await db.getUserByUsername(username);
        if (role !== 'user') await db.run('UPDATE users SET role = ? WHERE id = ?', [role, u.id]);
        return db.getUserById(u.id);
    };
    const ann = await mk(`jann${run}`), bob = await mk(`jbob${run}`), staff = await mk(`jmod${run}`, 'global_mod');
    // Signed in by the ov_token cookie: `t-<id>` stands for a verified session here.
    auth.authenticateWs = async (token) => (/^t-\d+$/.test(token || '') ? db.getUserById(Number(token.slice(2))) : null);
    const as = (u) => (u ? `ov_token=t-${u.id}` : '');

    const slot = async (uid, slug, title) => {
        const key = `${uid}${title.replace(/\W/g, '')}${run}`.padEnd(40, 'k');
        const id = Number((await db.run("INSERT INTO managed_streams (user_id, slug, title, protocol, stream_key, kind, created_at, updated_at) VALUES (?, ?, ?, 'jsmpeg', ?, 'normal', ov_now(), ov_now()) RETURNING id",
            [uid, slug, title, key])).lastInsertRowid);
        return { id, key };
    };
    const live = async (uid, ms, title) => Number((await db.run(`INSERT INTO streams (user_id, managed_stream_id, title, protocol, is_live, viewer_count, started_at, created_at)
        VALUES (?, ?, ?, 'jsmpeg', 1, 0, ov_now(), ov_now()) RETURNING id`, [uid, ms, title])).lastInsertRowid);

    const relay = new JSMPEGRelay({ basePort: 0, host: '127.0.0.1' });
    try {
        // A named unlisted slot.
        const name = `back${run}`;
        const hidden = await slot(ann.id, name, 'Back room');
        await db.run('UPDATE managed_streams SET unlisted = true WHERE id = ?', [hidden.id]);
        await live(ann.id, hidden.id, 'Back room stream');
        const ports = await relay.createChannel(hidden.key);
        for (const port of [ports.videoPort, ports.audioPort]) {
            const which = port === ports.videoPort ? 'picture' : 'sound';
            for (const u of [null, bob]) {
                const who = u ? 'another account' : 'signed out';
                assert.strictEqual(await watch(port, '', as(u)), 404, `${who}: a found ${which} port alone does not open a named unlisted slot`);
                assert.strictEqual(await watch(port, `/?slot=${hidden.id}`, as(u)), 404, `${who}: nor with the slot's number`);
                assert.strictEqual(await watch(port, '/?slot=nope', as(u)), 404, `${who}: nor with another name`);
                assert.strictEqual(await watch(port, `/?slot=${name}`, as(u)), 'opens', `${who}: with its name the ${which} opens`);
            }
            assert.strictEqual(await watch(port, '', as(ann)), 'opens', `its streamer opens the ${which} without the name`);
            assert.strictEqual(await watch(port, '', as(staff)), 'opens', 'and staff');
        }
        assert.strictEqual(relay.getViewerCount(hidden.key), 0, 'a refused socket is never a viewer');
        quiet('✅ a named unlisted slot\'s JSMPEG picture opens with its name, to its streamer and to staff only');

        // A listed stream opens by its port, as before.
        const open = await slot(bob.id, `open${run}`, 'Open');
        await live(bob.id, open.id, 'Open stream');
        const openPorts = await relay.createChannel(open.key);
        assert.strictEqual(await watch(openPorts.videoPort), 'opens', 'a listed stream\'s picture opens signed out');

        // A channel with no live stream behind it (the publisher's page opened it, the stream ended) shows nothing.
        const idle = await slot(bob.id, `idle${run}`, 'Idle');
        const idlePorts = await relay.createChannel(idle.key);
        assert.strictEqual(await watch(idlePorts.videoPort), 404, 'no live stream: nothing to watch');

        // A lookup that fails is not a public stream.
        const get = db.get;
        db.get = async () => { throw new Error('the database is away'); };
        try {
            assert.strictEqual(await watch(openPorts.videoPort), 404, 'a failed lookup refuses');
        } finally { db.get = get; }
        quiet('✅ a listed stream opens as before; no live stream, or a failed lookup, opens nothing');

        // The stream ends while its viewer is being checked: the viewer is not taken into the closed channel.
        const asked = relay.viewerRefusedFor;
        let letGo;
        const checking = new Promise((inCheck) => {
            relay.viewerRefusedFor = (key, req) => new Promise((r) => { letGo = () => r(asked(key, req)); inCheck(); });
        });
        const late = watch(openPorts.videoPort);
        await checking;
        relay.destroyChannel(open.key);
        letGo();
        const got = await late;
        assert.notStrictEqual(got, 'opens', `a viewer checked across the channel's end is not taken (${got})`);
        relay.viewerRefusedFor = asked;
        quiet('✅ a viewer whose stream ended during its check is not taken');

        // The player names the slot on the relay socket, from the stream it was given.
        const src = fs.readFileSync(path.join(__dirname, '../public/js/stream-player.js'), 'utf8');
        const start = src.indexOf('function initJSMPEG(');
        const fn = src.slice(start, src.indexOf('\n}\n', start) + 3);
        const opened = [];
        const sandbox = {
            window: { location: { hostname: 'openvibe.live', protocol: 'https:' } },
            document: { getElementById: () => ({ style: {} }), querySelector: () => null },
            JSMpeg: {}, playerType: null,
            getJsmpegBufferProfile: () => ({}), _setPlayerStatus() {}, _pushPlayerDiagnostic() {},
            startJSMPEG: (url) => opened.push(url),
        };
        vm.runInNewContext(fn, sandbox);
        sandbox.initJSMPEG({ videoPort: 9712 }, { unlisted: true, managed_stream_slug: 'back room' });
        sandbox.initJSMPEG({ videoPort: 9712, wsUrl: 'wss://ingest.openvibe.live:9712' }, { unlisted: true, managed_stream_slug: name });
        sandbox.initJSMPEG({ videoPort: 9714 }, { unlisted: false, managed_stream_slug: 'open' });
        assert.deepStrictEqual(opened, [
            'wss://openvibe.live:9712/?slot=back%20room',
            `wss://ingest.openvibe.live:9712/?slot=${name}`,
            'wss://openvibe.live:9714',
        ], 'the player adds the slot\'s name for an unlisted stream only');
        quiet('✅ the player names an unlisted slot on its relay socket');

        quiet('jsmpeg-viewer-gate: a JSMPEG port alone opens no stream its number would not');
        process.exit(0);
    } finally { relay.closeAll(); }
})().catch((err) => { console.error(err); process.exit(1); });
