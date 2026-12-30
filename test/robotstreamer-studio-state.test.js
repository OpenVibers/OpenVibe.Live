'use strict';
// Actual Studio handlers, with controlled fields/API responses only; no browser or relay process.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const ws = fs.readFileSync(require('node:path').join(__dirname, '../public/js/broadcast-workspace.js'), 'utf8');
const bc = fs.readFileSync(require('node:path').join(__dirname, '../public/js/broadcast.js'), 'utf8');
function cut(a, b) {
    const first = ws.indexOf(a), last = ws.indexOf(b, first + 1);
    assert.ok(first >= 0 && last > first, a);
    return ws.slice(first, last);
}
const source = bc.slice(bc.indexOf('const _rsSlotIntegrationCache'), bc.indexOf('function rsSlotIntegrationUsable'))
    + cut('let _wsSlotRsIntegration =', 'function _wsShowRestreamPlaces')
    + cut('function _wsApplySlotRsToLiveStreams', 'function _wsCanRelinkRestreamDest')
    // The restream sheet's own RobotStreamer Save (main #1668: a step of its submit, not a function of its own).
    + 'async function saveFixture() { const platform = "robotstreamer"; const slot = 41;'
    + cut('        if (_wsRestreamPlatforms[platform]?.isRobotStreamer) {', '        const body = {')
    + '}';
const valid = (id, enabled = true) => ({ has_token: true, enabled, robot_id: id, passthrough: false, stream_name: 'Fixture', managed_stream_id: 41 });
const list = (...ids) => ids.map(robot_id => ({ robot_id, robot_name: 'Fixture ' + robot_id, status: 'online', viewers: null }));
const flush = () => new Promise(setImmediate);
function node(extra = {}) {
    return { children: [], dataset: {}, style: {}, textContent: '', isConnected: true, focus() {},
        append(...items) { this.children.push(...items); }, ...extra };
}
function make() {
    const fields = new Map(), calls = [], notices = [], starts = [], stops = [], responses = new Map();
    const id = (n) => 'ws-rs-rs-' + n;
    for (const [n, value] of Object.entries({ username: 'fixture', password: 'fixture-only', token: '', 'robot-input': '', enabled: '', 'mirror-chat': '', status: '', 'roster-status': '' })) {
        fields.set(id(n), node({ value, checked: n === 'enabled' || n === 'mirror-chat' }));
    }
    const signIn = { open: true };
    fields.get(id('username')).closest = () => signIn;
    fields.set('ws-rs-platform', node({ value: 'robotstreamer' }));
    fields.set('bc-ws-restream-list', node());
    const fieldset = { hidden: true };
    const robotList = node({ contains: () => false, closest: () => fieldset, replaceChildren() { this.children = []; } });
    fields.set(id('robot-list'), robotList);
    const cards = () => robotList.children.filter(card => card.children?.length).map(card => card.children[0]);
    let closed = 0, holdStop = null;
    const overlay = { isConnected: true };
    const stream = { streamData: { managed_stream_id: 41 }, localStream: {}, _rsSlotIntegration: null };
    const context = vm.createContext({
        _wsState: { selectedId: 41 }, _wsRenderRestreamList() {}, updateRsRestreamSlotUI() {},
        _wsShowSlotRsRosterStatus() {}, _wsShowRestreamPlaces() {}, _wsLoadOAuthStatus: async () => ({}),
        _wsRestreamPlatforms: { robotstreamer: { isRobotStreamer: true } },
        broadcastState: { streams: new Map([[91, stream]]) },
        rsSlotIntegrationUsable: row => row?.enabled && row?.has_token && !!row?.robot_id,
        stopRobotStreamerRestream: (id) => { stops.push(id); return holdStop ? holdStop() : Promise.resolve(); },
        startRobotStreamerRestream: (id) => { starts.push([id, stream._rsSlotIntegration.robot_id]); return Promise.resolve(); },
        toast: (text) => notices.push(text),
        api: async (route, opts) => {
            calls.push({ route, payload: { ...opts?.body } });
            const next = responses.get(route);
            if (!next) throw new Error('Unknown fixture route ' + route);
            return next();
        },
        document: {
            activeElement: null,
            getElementById: (key) => fields.get(key),
            createElement: () => node(),
            querySelector: (selector) => (selector === '[name="ws-rs-rs-robot"]:checked' ? cards().find(input => input.checked) || null : null),
        },
        overlay, close() { closed++; overlay.isConnected = false; },
        button: { isConnected: true, disabled: false },
    });
    vm.runInContext(source, context);
    return { fields, id, calls, notices, stops, starts, responses, stream, cards, signIn,
        holdStop: (fn) => { holdStop = fn; },
        eval: (s) => vm.runInContext(s, context),
        seed: (row) => { context.seeded = row; vm.runInContext('_wsSetCurrentRsSettings(41, seeded);', context); stream._rsSlotIntegration = row; },
        payloads: () => calls.filter(x => x.route === '/robotstreamer/integration').map(x => x.payload),
        closed: () => closed,
    };
}
const login = (row, robots, changed = true) => ({ integration: row, available_robots: robots, robot_list_available: true, robot_count: robots.length, changed, binding_changed: changed, user_name: 'fixture' });
(async () => {
    {
        const t = make();
        t.responses.set('/robotstreamer/integration/login', () => login(valid('33'), list('33')));
        t.responses.set('/robotstreamer/integration', () => ({ integration: valid('33'), changed: false, binding_changed: false }));
        await t.eval('_wsRsLogin(button, 41)');
        await flush();
        assert.equal(t.fields.get(t.id('token')).value, '');
        assert.equal(t.fields.get(t.id('token')).placeholder, 'Token saved for this slot');
        assert.equal(t.fields.get(t.id('password')).value, '');
        assert.deepEqual(t.cards().filter(card => card.checked).map(card => card.value), ['33']);
        assert.equal(t.eval('_wsSlotRsIntegration.robot_id'), '33');
        const lifecycle = [t.stops.length, t.starts.length];
        await t.eval('saveFixture()');
        await flush();
        assert.deepEqual(t.payloads().map(p => [p.token, p.robot_input, p.managed_stream_id]), [['', undefined, 41]]);
        assert.equal(t.closed(), 1);
        assert.deepEqual([t.stops.length, t.starts.length], lifecycle, 'unchanged Save does not cut existing browser playback/rebroadcast');
    }
    {
        const t = make();
        t.seed(valid('9'));
        let release;
        t.responses.set('/restream/destinations?managed_stream_id=41', () => new Promise(r => { release = r; }));
        t.responses.set('/robotstreamer/integration?managed_stream_id=41&settings_only=1', () => ({ exists: true, integration: valid('9') }));
        t.responses.set('/restream/places', () => null);
        const ongoing = t.eval('_wsLoadRestreamDests(41)');
        t.responses.set('/robotstreamer/integration/login', () => login({ ...valid('', false), robot_id: '' }, list('10', '11')));
        await t.eval('_wsRsLogin(button, 41)');
        release({ destinations: [] });
        await ongoing;
        assert.equal(t.eval('_wsSlotRsIntegration.robot_id'), '', 'a slot read sent before Login cannot bring the old robot back');
        assert.equal(t.cards().some(card => card.value === '9'), false);
        for (const card of t.cards()) card.checked = card.value === '11';
        t.responses.set('/robotstreamer/integration', () => ({ integration: valid('11'), changed: true, binding_changed: true }));
        await t.eval('saveFixture()');
        await flush();
        assert.deepEqual(t.payloads().map(p => [p.token, p.robot_input, p.managed_stream_id]), [['', '11', 41]], 'relink saves the robot chosen, never the former one');
    }
    {
        const t = make();
        const releases = [];
        t.seed(valid('9'));
        t.holdStop(() => new Promise(r => releases.push(r)));
        t.eval('_wsApplySlotRsToLiveStreams(41, {enabled:true,has_token:true,robot_id:"10"}, {bindingChanged:true})');
        t.eval('_wsApplySlotRsToLiveStreams(41, {enabled:true,has_token:true,robot_id:"11"}, {bindingChanged:true})');
        releases[1](); await flush();
        releases[0](); await flush();
        assert.deepEqual(t.starts, [[91, '11']], 'late former browser operation does not restart after its replacement');
        const before = t.stops.length;
        t.eval('_wsApplySlotRsToLiveStreams(41, {enabled:true,has_token:true,robot_id:"11"}, {changed:false})');
        await flush(); assert.equal(t.stops.length, before);
    }
    {
        const t = make();
        t.seed(valid('9'));
        let release;
        t.responses.set('/robotstreamer/integration/login', () => new Promise(ok => { release = ok; }));
        const older = t.eval('_wsRsLogin(button, 41)');
        t.fields.get(t.id('robot-input')).value = '22';
        t.responses.set('/robotstreamer/integration', () => ({ integration: valid('22'), changed: true, binding_changed: true }));
        await t.eval('saveFixture()');
        release(login(valid('9'), list('9')));
        await older;
        assert.equal(t.stream._rsSlotIntegration.robot_id, '22', 'late Login must not replace the newer Save');
        assert.equal(t.eval('_wsSlotRsIntegration.robot_id'), '22');
    }
    console.log('RobotStreamer Studio: stored Login token, late slot read after Login, relink choice, and browser restart fencing passed');
})().catch(err => { console.error(err); process.exitCode = 1; });

// The browser uses the real relay phase from the Start reply, with either chat preference.
(async () => {
    const from = bc.indexOf('let _rsServerActionVersion');
    const to = bc.indexOf('/** Start or retry RS restream', from);
    assert.ok(from >= 0 && to > from);
    for (const mirror_chat of [false, true]) {
        let status; const notices = [];
        const context = vm.createContext({
            broadcastState: { activeStreamId: 91 }, getRsRestreamSlotStreamId: () => 91,
            getStreamState: () => ({ streamData: { managed_stream_id: 41 } }),
            rsSlotIntent: () => () => true, _lastRsServerStatuses: {},
            updateRestreamControlPanel() {}, updateRsRestreamSlotUI() {},
            setRobotStreamerStatus: (text, tone) => notices.push({ text, tone }),
            api: async () => {
                if (status === 'failed') throw new Error('RobotStreamer relay could not start');
                return { status: { state: status, mirror_chat } };
            }, toast() {},
        });
        vm.runInContext(bc.slice(from, to), context);
        for (const [phase, tone, message] of [
            ['starting', 'info', /starting/], ['restarting', 'info', /reconnecting/],
            ['live', 'success', /Restreaming/], ['failed', 'error', /could not start/],
        ]) {
            status = phase;
            notices.length = 0;
            await vm.runInContext('startRsServerRestream(91)', context);
            assert.match(notices[0].text, /starting/);
            assert.equal(notices.at(-1).tone, tone, phase);
            assert.match(notices.at(-1).text, message);
            assert.equal(notices.some(n => n.tone === 'success'), phase === 'live');
        }
        const before = notices.length;
        vm.runInContext("showRsServerState(92, { state: 'live' })", context);
        assert.equal(notices.length, before, 'a different slot does not update the selected notice');
    }
    console.log('Broadcaster: truthful pending, reconnecting, live and refused Start in both modes');
})().catch(err => { console.error(err); process.exitCode = 1; });
