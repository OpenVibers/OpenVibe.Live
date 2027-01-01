'use strict';
// An unlisted slot's name is the only key to it (#1888, the review of 224ecfef). On the real schema and the real routes:
//   1. nobody else is told the name: the PiP picker leaves another account's unlisted slots out, a PiP save cannot pick
//      one by its number, and a PiP picked before the slot was unlisted no longer shows (nor tells the name);
//   2. the name is written with the save, or the save fails: a naming that throws leaves the slot as it was (not
//      unlisted and nameless, open by its number), and a late second save that read the slot before the first named
//      it keeps that name (the link the owner already copied);
//   3. the studio's chat overlay address (and its address chip) follow the saved name, and offer no number for an
//      unlisted slot, which would leave OBS waiting for chat while the stream is live.
//   node --import ./test/helpers/pg-preload.mjs test/unlisted-share-name.test.js
const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const path = require('path');
const vm = require('vm');
const express = require('express');

process.env.NODE_ENV = 'test';
console.warn = () => {};
console.error = () => {};
const quiet = console.log;
console.log = (...a) => { if (!/^\[/.test(String(a[0]))) quiet(...a); };

const fnText = (src, name) => {
    const start = src.indexOf(`function ${name}(`);
    assert.ok(start >= 0, `${name} is in the studio`);
    return src.slice(start, src.indexOf('\n}\n', start) + 2);
};

const db = require('../server/db/database');
(async () => {
    await db.initDb();
    const auth = require('../server/auth/auth');
    const signIn = async (req) => { const u = await db.getUserById(Number(req.headers['x-test-user'] || 0)); if (u) req.user = u; return u; };
    auth.requireAuth = async (req, res, next) => ((await signIn(req)) ? next() : res.status(401).json({ error: 'Authentication required' }));
    auth.optionalAuth = async (req, res, next) => { await signIn(req); next(); };

    const run = Date.now().toString(36).slice(-6);   // the test database may outlive a run: its own names
    const A = `sann${run}`, B = `sbob${run}`;
    const mk = async (username) => {
        await db.createUser({ username, email: `${username}@x`, password_hash: 'x', display_name: username, stream_key: username.padEnd(32, '0') });
        const id = (await db.getUserByUsername(username)).id; await db.ensureChannel(id); return id;
    };
    const ann = await mk(A), bob = await mk(B);
    let made = 0;
    const slot = async (uid, slug, title) => Number((await db.run('INSERT INTO managed_streams (user_id, slug, title, protocol, stream_key, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ov_now(), ov_now()) RETURNING id',
        [uid, slug, title, 'webrtc', `${uid}k${++made}${run}`.padEnd(40, 'a')])).lastInsertRowid);
    const live = async (uid, ms, title) => Number((await db.run(`INSERT INTO streams (user_id, managed_stream_id, title, protocol, is_live, viewer_count, started_at, media_seen_at, created_at)
        VALUES (?, ?, ?, 'webrtc', 1, 2, datetime('now', '-5 minutes'), ov_now(), ov_now()) RETURNING id`, [uid, ms, title])).lastInsertRowid);

    require('../server/media-proxy/lookups').publicVodsForStreams = async () => new Map();
    require('../server/media-proxy/lookups').publicPartsForStreams = async () => new Map();
    const media = require('../server/media-client');
    media.listVods = async () => ({ vods: [], total: 0 }); media.listClips = async () => ({ clips: [], total: 0 }); media.viewCounts = async () => ({});
    const app = express();
    app.use(express.json());
    app.use('/api/streams', require('../server/streaming/routes'));
    const server = await new Promise((r) => { const s = http.createServer(app).listen(0, '127.0.0.1', () => r(s)); });
    const call = async (method, p, { as = null, body } = {}) => {
        const r = await fetch(`http://127.0.0.1:${server.address().port}/api${p}`, { method, headers: { 'content-type': 'application/json', ...(as ? { 'x-test-user': String(as) } : {}) }, body: body ? JSON.stringify(body) : undefined });
        const text = await r.text();
        let body2 = null; try { body2 = text ? JSON.parse(text) : null; } catch { body2 = null; }
        return { status: r.status, text, body: body2 };
    };
    const liveIds = (b) => ((b && b.streams) || []).filter((s) => s.is_live).map((s) => Number(s.id));
    const NAME = /^u[a-km-z2-9]{15}$/;

    try {
        // ── 1. Nobody else is told the name ─────────────────────────────────────────────────────────────────────
        {
            const room = await slot(ann, null, 'Room');
            const roomSid = await live(ann, room, 'Room stream');
            const open = await slot(ann, `open${run}`, 'Open');
            const host = await slot(bob, `host${run}`, 'Bob host');
            const hostSid = await live(bob, host, 'Bob host stream');
            // Bob picks Ann's room as a PiP while it is listed, then Ann makes it unlisted (the save names it).
            assert.strictEqual((await call('PUT', `/streams/managed/${host}/pips`, { as: bob, body: { pips: [{ source_msid: room }] } })).status, 200);
            const saved = await call('PUT', `/streams/managed/${room}`, { as: ann, body: { unlisted: true } });
            assert.strictEqual(saved.status, 200);
            const name = saved.body.managed_stream.slug;
            assert.match(String(name), NAME);

            // The picker: another account sees Ann's listed slot, not the unlisted one, and never its name.
            const picked = await call('GET', `/streams/pip-sources?username=${A}`, { as: bob });
            assert.strictEqual(picked.status, 200);
            assert.deepStrictEqual(picked.body.slots.map((s) => s.id), [open], 'another account\'s picker: the listed slot only');
            assert.ok(!picked.text.includes(name), 'the picker does not tell the name');
            // Ann's own picker (by her name and without one) still has it, with its name.
            for (const p of [`/streams/pip-sources?username=${A}`, '/streams/pip-sources']) {
                const own = await call('GET', p, { as: ann });
                assert.ok(own.body.slots.some((s) => s.id === room && s.slug === name), `${p}: the owner's own picker has it`);
            }

            // Picked before it was unlisted: no longer drawn over Bob's stream, nor named, in any read of it.
            const pips = await call('GET', `/streams/managed/${host}/pips`, { as: bob });
            assert.deepStrictEqual(pips.body.pips, [], 'Bob\'s PiP list leaves it out');
            assert.ok(!pips.text.includes(name));
            const hostRead = await call('GET', `/streams/${hostSid}`);
            assert.strictEqual(hostRead.status, 200);
            assert.ok(!hostRead.text.includes(name), 'the host stream\'s read does not tell the name');
            assert.ok(!(hostRead.body.pip_overlays || []).some((p) => p.source_msid === room), 'and does not draw it');
            const channel = await call('GET', `/streams/channel/${B}`);
            assert.ok(!channel.text.includes(name), 'Bob\'s channel page does not tell the name');
            assert.ok(!channel.text.includes(`"stream_id":${roomSid}`), 'nor play the unlisted stream');

            // Picking it again by its number (numbers count up): as if there were no such slot.
            const again = await call('PUT', `/streams/managed/${host}/pips`, { as: bob, body: { pips: [{ source_msid: room }] } });
            assert.strictEqual(again.status, 404, 'another account\'s unlisted slot cannot be picked by its number');
            assert.ok(!again.text.includes(name));
            assert.deepStrictEqual(await db.getPipsForManagedStream(host), []);
            // Ann's own unlisted slot over her own stream: her choice, as before.
            const annHost = await slot(ann, `annhost${run}`, 'Ann host');
            assert.strictEqual((await call('PUT', `/streams/managed/${annHost}/pips`, { as: ann, body: { pips: [{ source_msid: room }] } })).status, 200);
            assert.deepStrictEqual((await db.getPipsForManagedStream(annHost, { own: true })).map((p) => p.source_msid), [room], 'her own read (the editor, her player) lists it');
            assert.deepStrictEqual(await db.getPipsForManagedStream(annHost), [], 'a viewer\'s read of her listed stream does not: its name is the key to it');
            // Listed again, Bob may pick it like any other.
            assert.strictEqual((await call('PUT', `/streams/managed/${room}`, { as: ann, body: { unlisted: false } })).status, 200);
            assert.strictEqual((await call('PUT', `/streams/managed/${host}/pips`, { as: bob, body: { pips: [{ source_msid: room }] } })).status, 200);
            assert.deepStrictEqual((await db.getPipsForManagedStream(host)).map((p) => p.source_msid), [room]);
        }

        // ── 2. The name is written with the save, or the save fails ─────────────────────────────────────────────
        {
            // The naming fails (here its random bytes): the save says so and changes nothing, so the slot is not left
            // unlisted with no name, open by its number.
            const bare = await slot(ann, null, 'Bare');
            const bareSid = await live(ann, bare, 'Bare stream');
            const randomBytes = crypto.randomBytes;
            crypto.randomBytes = () => { throw new Error('no entropy'); };
            let failed;
            try { failed = await call('PUT', `/streams/managed/${bare}`, { as: ann, body: { unlisted: true, title: 'Bare, hidden' } }); } finally { crypto.randomBytes = randomBytes; }
            assert.notStrictEqual(failed.status, 200, 'a save whose naming failed does not answer success');
            const after = await db.getManagedStreamById(bare);
            assert.strictEqual(!!after.unlisted, false, 'and leaves no unlisted slot without a name');
            assert.strictEqual(after.slug, null);
            assert.strictEqual(after.title, 'Bare', 'nothing of that save is written');
            // The next save names it, and its number no longer opens it.
            const retried = await call('PUT', `/streams/managed/${bare}`, { as: ann, body: { unlisted: true } });
            assert.strictEqual(retried.status, 200);
            const bareName = retried.body.managed_stream.slug;
            assert.match(String(bareName), NAME);
            assert.ok(!liveIds((await call('GET', `/streams/channel/${A}?slot=${bare}`)).body).includes(bareSid), 'named: the number opens nothing');
            assert.ok(liveIds((await call('GET', `/streams/channel/${A}?slot=${bareName}`)).body).includes(bareSid));

            // A late second save that read the slot before the first one named it: the studio's form sends its empty
            // name box (slug: null), with the switch on or without it. The name the owner copied stays.
            for (const late of [{ unlisted: true, slug: null, title: 'Late one' }, { slug: null, title: 'Late two' }]) {
                const ms = await slot(ann, null, 'Racy');
                const before = await db.getManagedStreamById(ms);   // what the late save read
                const first = await call('PUT', `/streams/managed/${ms}`, { as: ann, body: { unlisted: true } });
                const copied = first.body.managed_stream.slug;
                assert.match(String(copied), NAME);
                const read = db.getManagedStreamById;
                let once = true;
                db.getManagedStreamById = async (id) => { if (once && Number(id) === ms) { once = false; return before; } return read(id); };
                let second;
                try { second = await call('PUT', `/streams/managed/${ms}`, { as: ann, body: late }); } finally { db.getManagedStreamById = read; }
                assert.strictEqual(second.status, 200, JSON.stringify(late));
                assert.strictEqual(second.body.managed_stream.slug, copied, `${JSON.stringify(late)}: the late save keeps the first save's name`);
                const now = await db.getManagedStreamById(ms);
                assert.strictEqual(now.slug, copied);
                assert.strictEqual(!!now.unlisted, true);
                assert.strictEqual(now.title, late.title, 'and writes what it changed');
            }
            // Listed, an empty name box still clears the name, as before.
            const listed = await slot(ann, `clear${run}`, 'Clear');
            assert.strictEqual((await call('PUT', `/streams/managed/${listed}`, { as: ann, body: { slug: null } })).body.managed_stream.slug, null);
            // Turning it listed in the same save as clearing the name clears it (it is the number's again).
            const off = await slot(ann, null, 'Off');
            const offName = (await call('PUT', `/streams/managed/${off}`, { as: ann, body: { unlisted: true } })).body.managed_stream.slug;
            assert.match(String(offName), NAME);
            assert.strictEqual((await call('PUT', `/streams/managed/${off}`, { as: ann, body: { unlisted: false, slug: null } })).body.managed_stream.slug, null);
            // A name the owner types is theirs.
            assert.strictEqual((await call('PUT', `/streams/managed/${off}`, { as: ann, body: { unlisted: true, slug: `mine${run}` } })).body.managed_stream.slug, `mine${run}`);
        }

        // ── 3. The studio's chat overlay address and address chip ───────────────────────────────────────────────
        {
            const src = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'broadcast-workspace.js'), 'utf8');
            const ms = await slot(ann, null, 'Studio');
            const sid = await live(ann, ms, 'Studio stream');
            const els = {};
            // innerHTML sets textContent, as in a page (the chip's copy button reads the text).
            const el = (id) => (els[id] = els[id] || { id, hidden: false, disabled: false, textContent: '', value: '', tagName: id === 'gl-link' ? 'A' : 'DIV',
                href: '', removeAttribute(k) { this[k] = ''; }, get innerHTML() { return this.textContent; }, set innerHTML(v) { this.textContent = String(v); } });
            const buttons = [{ disabled: false }, { disabled: false }];
            const numberBase = `https://openvibe.live/overlay/chat/${A}/${ms}`;
            const box = { dataset: { ovBase: numberBase }, querySelector: () => null, querySelectorAll: (q) => (q === '.gl-ov-url .gl-ov-btn' ? buttons : []) };
            el('bc-ws-overlay-url').value = numberBase;   // the panel as it was drawn, the slot listed
            const copied = [];
            const ctx = {
                document: { getElementById: el, querySelector: (q) => (q === '.gl-ov' ? box : null) },
                location: { origin: 'https://openvibe.live' }, window: { location: { origin: 'https://openvibe.live' }, open: (u) => copied.push(`open ${u}`) },
                URLSearchParams, currentUser: { username: A }, channelPath: (u, sl) => `/@${u}/${sl}`, esc: (t) => String(t),
                copyWords: async (t) => { copied.push(t); return true; }, toast() {}, prompt() {}, _wsCopyText: (t) => copied.push(t),
                _glDetailsSummary: () => '', _glHowSummary: () => '', _glMethodIcon: () => '', _glRecSummary: () => '', _glListedSummary: () => '',
                _glWeatherSummary: () => '', _glAddressName: (u) => u.username, _wsState: {},
            };
            vm.createContext(ctx);
            const names = ['_glSyncSummaries', '_glSyncUnlisted', '_glUnlistedLink', '_glOverlayUrl', '_wsCopyOverlayUrl', '_wsPreviewOverlay', '_glCopyLink'];
            if (src.includes('function _glOverlayBase(')) names.push('_glOverlayBase');
            vm.runInContext(names.map((n) => fnText(src, n)).join('\n') + '\nthis.sync = _glSyncSummaries; this.copy = _wsCopyOverlayUrl; this.preview = _wsPreviewOverlay; this.copyLink = _glCopyLink;', ctx);

            // Switched to unlisted, the save not back yet: no address to copy, neither the overlay's nor the chip's.
            ctx._wsState.selectedMs = { id: ms, unlisted: true, slug: null };
            ctx.sync(); ctx.copy(); ctx.preview(); ctx.copyLink();
            await new Promise((r) => setImmediate(r));
            assert.ok(!el('bc-ws-overlay-url').value.includes(`/${ms}`), 'while it is named, the overlay offers no number');
            assert.ok(buttons.every((b) => b.disabled), 'and its copy and open buttons wait');
            assert.ok(!el('gl-link').innerHTML.includes(`/${ms}`), 'nor does the address chip');
            assert.deepStrictEqual(copied, [], 'nothing is copied or opened');

            // The save is back with the name: the overlay's address is the name, and OBS finds the live stream by it.
            const saved = await call('PUT', `/streams/managed/${ms}`, { as: ann, body: { unlisted: true } });
            const name = saved.body.managed_stream.slug;
            assert.match(String(name), NAME);
            ctx._wsState.selectedMs = { ...ctx._wsState.selectedMs, ...saved.body.managed_stream };
            ctx.sync();
            const url = el('bc-ws-overlay-url').value;
            assert.strictEqual(url, `https://openvibe.live/overlay/chat/${A}/${name}`, 'the open panel\'s overlay address follows the name');
            assert.ok(buttons.every((b) => !b.disabled));
            ctx.copy(); await new Promise((r) => setImmediate(r));
            assert.deepStrictEqual(copied, [url]);
            // What public/obs/chat.html asks with that address (signed out, as OBS is) finds the stream; the number did not.
            const asked = decodeURIComponent(new URL(url).pathname.split('/').pop());
            assert.ok(liveIds((await call('GET', `/streams/channel/${A}?slot=${encodeURIComponent(asked)}`)).body).includes(sid), 'OBS gets the chat');
            assert.ok(!liveIds((await call('GET', `/streams/channel/${A}?slot=${ms}`)).body).includes(sid), 'the number it showed before finds nothing');

            // A listed slot without a name keeps its number, as before.
            ctx._wsState.selectedMs = { id: ms, unlisted: false, slug: null };
            ctx.sync();
            assert.strictEqual(el('bc-ws-overlay-url').value, numberBase);
            assert.strictEqual(el('gl-link').innerHTML, `OpenVibe.Live/@${A}/${ms}`);
        }
        quiet('unlisted-share-name: the name is told to nobody else, written with the save or not at all, and the studio offers no number');
        process.exit(0);
    } finally { server.close(); }
})().catch((err) => { console.error = (...a) => process.stderr.write(a.join(' ') + '\n'); console.error(err); process.exit(1); });
