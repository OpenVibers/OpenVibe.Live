'use strict';
// Queue labels come from the requester, not the current holder of a saved handle.
// Run via npm test -- media-request-labels (disposable DB, loopback HTTP, no downloads).
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { parseHTML } = require('linkedom');
const { ids } = require('openvibe-contracts');
const express = require('express');
process.env.LIVE_DRILL = '1';
process.env.NODE_ENV = 'test';
const db = require('../server/db/database');
const queue = require('../server/media/media-queue');
const projection = require('../server/auth/subject-projection');

function render(state) {
    const read = file => fs.readFileSync(path.join(__dirname, '..', 'public', file), 'utf8');
    const { document } = parseHTML(read('media-player.html'));
    const player = vm.createContext({ document, window: { addEventListener() {} }, state });
    vm.runInContext(read('js/media-player.js'), player);
    vm.runInContext("mpState = state; mpChannel = { username: 'broadcaster', display_name: 'BroadCaster' }; mpCurrentRequestId = state.now_playing.id; renderPage();", player);
    assert.equal(document.getElementById('mp-channel-link').getAttribute('href'), '/@broadcaster');
    const studio = parseHTML(read('fragments/broadcast.html')).document;
    const js = read('js/broadcast.js');
    vm.runInNewContext(js.slice(js.indexOf('function _renderMediaPip()'), js.indexOf('function _loadMediaPipScriptOnce')) + '\n_renderMediaPip();',
        { document: studio, _mediaPipState: state, _mediaPipCurrentId: state.now_playing.id });
    const channel = read('js/app-channel.js');
    const item = vm.runInContext(channel.slice(channel.indexOf('function _mediaThumbHTML('), channel.indexOf('function _mediaShortError('))
        + '\n_mediaItemHTML(state.queue[0], 1);', Object.assign(player, { _mediaCanManage: false }));
    const card = parseHTML(item).document;
    return { document, studio, card, player };
}

(async () => {
    assert.ok(globalThis.__ovLiveTestDb, 'use the isolated Live test database');
    await db.initDb();
    const A = ids.newId('user'), B = ids.newId('user');
    await db.run(`INSERT INTO users (id, username, display_name) OVERRIDING SYSTEM VALUE VALUES
        (1,'broadcaster','BroadCaster'), (2,'river','RiVer'), (3,'brook','Brook'), (4,'local','Local')`);
    await db.run(`INSERT INTO linked_accounts (user_id, service, service_user_id, subject_id) VALUES
        (2,'network','102',?), (3,'network','103',?), (4,'twitch','104',?)`, [A, B, B]);
    const add = async (id, user, snapshot, status) => db.run(`INSERT INTO media_requests
        (id, streamer_id, user_id, username, title, provider, input, canonical_url, status, cost, queue_position)
        OVERRIDING SYSTEM VALUE VALUES (?, 1, ?, ?, 'Music', 'audio', 'track', ?, ?, 0, ?)`, [id, user, snapshot, `track-${id}`, status, id]);
    await add(10, 2, 'river', 'playing');
    await add(11, 2, 'river', 'pending');
    await add(12, 3, 'brook', 'pending');
    await add(13, 4, 'Twitch <Guest>', 'pending');
    await add(14, 2, 'river', 'played');
    const app = express();
    app.use('/api/media', require('../server/media/routes'));
    const server = app.listen(0, '127.0.0.1');
    await new Promise(resolve => server.once('listening', resolve));
    try {
        const read = async () => {
            const res = await fetch(`http://127.0.0.1:${server.address().port}/api/media/channel/broadcaster`);
            assert.equal(res.status, 200);
            return (await res.json()).state;
        };
        assert.equal((await read()).now_playing.display_name, 'RiVer', 'a verified local label works before the first event');
        const change = (subject, nid, revision, username, display_name) => projection.apply({
            subject: { type: 'user', id: subject }, network_user_id: nid, revision, username, display_name,
            role: 'user', banned: false, changed: ['username', 'display_name']
        });
        await change(A, 102, 1, 'ocean', 'Ocean');
        await change(B, 103, 1, 'river', 'RIVER');
        await change(A, 102, 2, 'ocean', 'OcEaN');
        const state = await read();
        for (const r of [state.now_playing, state.queue[0], state.history[0]]) {
            assert.equal(r.user_id, 2);
            assert.equal(r.display_name, 'OcEaN');
            assert.equal(r.username, 'ocean', 'no public old/new name pair');
            for (const k of ['subject_id', 'service_user_id', 'file_path', 'last_error']) assert.ok(!(k in r));
        }
        assert.equal(state.queue[1].display_name, 'RIVER');
        assert.equal(state.queue[2].username, 'Twitch <Guest>');
        assert.ok(!state.queue[2].display_name, 'no Network lookup by a local or provider name');
        const raw = await db.getMediaRequestById(10);
        assert.equal(raw.username, 'river', 'the stored request is untouched');
        const frames = [];
        queue.broadcast = async (_, frame) => frames.push(frame);
        await queue.broadcastQueueUpdate(1);
        await queue.broadcastNowPlaying(1, raw);
        assert.equal(frames[0].state.queue[0].display_name, 'OcEaN');
        assert.equal(frames[1].request.display_name, 'OcEaN');
        assert.equal(frames[1].request.username, 'ocean');
        assert.equal(raw.username, 'river');
        await queue.broadcastNowPlaying(1, { user_id: null, username: 'river' });
        assert.deepEqual(frames[2].request, { user_id: null, username: 'river', failed: false }, 'tip aliases stay text, even when the handle belongs to B');
        const { document, studio, card, player } = render(state);
        assert.equal(studio.getElementById('bc-media-pip-requester').textContent, 'Requested by OcEaN');
        assert.deepEqual(Array.from(studio.querySelectorAll('.bc-pip-queue-user'), e => e.textContent), ['OcEaN', 'RIVER', 'Twitch <Guest>']);
        assert.match(card.querySelector('.ch-media-sub').textContent, /requested by OcEaN/);
        for (const id of ['mp-now-meta', 'mp-now-card', 'mp-queue-list', 'mp-history-list']) assert.match(document.getElementById(id).textContent, /OcEaN/);
        assert.ok(!studio.querySelector('guest') && !document.querySelector('guest'));
        vm.runInContext("mpState = { now_playing: { ...mpState.now_playing, display_name: 'OcEan' } }; renderNowPlaying();", player);
        assert.equal(document.getElementById('mp-now-meta').textContent, 'Requested by OcEan', 'a now-playing frame refreshes the heading too');
        const markup = '<b>Test & "label"</b>';
        const unsafe = { ...state, queue: [{ ...state.queue[0], display_name: markup }] };
        const html = render(unsafe);
        for (const el of [html.studio.querySelector('.bc-pip-queue-user'), html.document.getElementById('mp-queue-list'), html.card.querySelector('.ch-media-sub')]) {
            assert.ok(el.textContent.includes(markup) && !el.querySelector('b'), 'a display label is text, not markup');
        }
        await db.run("INSERT INTO linked_accounts (user_id, service, service_user_id, subject_id) VALUES (2, 'network', '202', ?)", [ids.newId('user')]);
        assert.ok(!(await read()).now_playing.display_name, 'ambiguous links do not grant a verified label');
        await db.run("UPDATE linked_accounts SET subject_id = 'unverified' WHERE user_id = 3 AND service = 'network'");
        assert.ok(!(await read()).queue[1].display_name, 'malformed subjects do not grant a verified label');
        console.log('Media requester names: HTTP, both push frames, Studio, channel and player; reuse, casing, aliases and escaping passed.');
    } finally {
        await new Promise(resolve => server.close(resolve));
        await globalThis.__ovLiveTestDbClose();
    }
})().catch(err => { console.error(err); process.exitCode = 1; });
