/**
 * A RobotStreamer save that refreshes nothing upstream keeps the robot choices already loaded,
 * in Go Live (public/js/broadcast.js) and in Studio (public/js/broadcast-workspace.js).
 *
 * Unchanged, validated credentials skip the upstream check (and the rate-limit quota), so a
 * local save such as Mirror chat off or Disable answers an empty available_robots. That used to
 * replace the loaded list and empty the robot picker. The server now says robots_refreshed:
 * true for a list it just fetched (which may genuinely be empty: then the picker empties) and
 * false when no refresh ran (then the loaded choices stay). The real save and load functions
 * run here against stubbed api() and DOM.
 *
 * dummy-replacement-no-refresh: the choices kept are only ever the ones loaded for the same
 * binding (slot, token, robot). An unrefreshed answer for a replaced binding (another robot, a
 * re-validated or rotated token, another robots_binding) shows its own (empty) list, never the
 * former binding's; the same binding keeps its choices.
 *
 *   node test/rs-robot-choices.test.js
 */
'use strict';
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const root = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');
const bc = read('public/js/broadcast.js');
const ws = read('public/js/broadcast-workspace.js');

/** The source of a top-level function declaration, braces matched (after its parameter list). */
function extract(src, name) {
    const m = new RegExp(`(?:async )?function ${name}\\(`).exec(src);
    assert.ok(m, `${name}() must exist`);
    let i = m.index + m[0].length;
    for (let parens = 1; parens; i++) { if (src[i] === '(') parens++; else if (src[i] === ')') parens--; }
    i = src.indexOf('{', i);
    for (let depth = 0; i < src.length; i++) {
        if (src[i] === '{') depth++;
        else if (src[i] === '}' && --depth === 0) return src.slice(m.index, i + 1);
    }
    throw new Error(`unbalanced ${name}`);
}

const ROBOTS = [{ robot_id: '55', robot_name: 'Fiftyfive' }, { robot_id: '56', robot_name: 'Fiftysix' }];
const localSave = (slot) => ({ integration: { enabled: true, mirror_chat: false, has_token: true, robot_id: '55', managed_stream_id: slot, available_robots: [], robots_refreshed: false } });
const refreshedEmpty = (slot) => ({ integration: { enabled: true, mirror_chat: true, has_token: true, robot_id: '55', managed_stream_id: slot, available_robots: [], robots_refreshed: true } });
const refreshedList = (slot) => ({ integration: { enabled: true, mirror_chat: true, has_token: true, robot_id: '55', managed_stream_id: slot, available_robots: ROBOTS, robots_refreshed: true } });
// The same slot, bound to something else, answered without a refresh (a local save or a failed reload).
const REPLACED = {
    'another robot': { robot_id: '77' },
    'a re-validated (replaced) token': { last_validated_at: '2026-12-22T10:00:00.000Z' },
    'another account': { owner_id: '900' },
};
const replaced = (slot, change) => ({ integration: { ...localSave(slot).integration, ...change } });
// The server's opaque binding id, when the answer carries one.
const withBinding = (answer, id) => ({ ...answer, integration: { ...answer.integration, robots_binding: id } });

(async () => {
    // ── Go Live ──────────────────────────────────────────────────────────────
    {
        let answer = null;
        let slotId = 7;
        let payload = { enabled: true, mirror_chat: false, token: '', robot_input: '55', managed_stream_id: 7 };
        const ctx = {
            console: { log() {}, warn() {} },
            Number, Array, Map,
            api: async () => answer,
            document: { getElementById: () => null },
            toast() {}, setRobotStreamerStatus() {}, syncRobotStreamerUI() {},
            getRobotStreamerFormData: () => payload,
            _rsNeedsSlot: () => false,
            _restreamPanelSlotId: () => slotId,
            _rsSlotIntegrationCache: new Map(),
            getStreamState: () => null,
            broadcastState: { streams: new Map(), robotStreamer: { loaded: false, availableRobots: [] } },
            _robotStreamerIntegrationPromise: null,
        };
        vm.createContext(ctx);
        // The helpers are optional here so an older save, which had none, fails on what it does.
        const helpers = ['rsRobotBinding', 'rsRobotChoices'].filter((n) => new RegExp(`function ${n}\\(`).test(bc)).map((n) => extract(bc, n));
        vm.runInContext([...helpers, ...['loadRobotStreamerIntegration', 'saveRobotStreamerIntegration'].map((n) => extract(bc, n))].join('\n'), ctx);
        const rs = () => ctx.broadcastState.robotStreamer;

        answer = refreshedList(7);
        await ctx.loadRobotStreamerIntegration();
        assert.deepStrictEqual(rs().availableRobots.map((r) => r.robot_id), ['55', '56'], 'Go Live loads the slot\'s robots');

        answer = localSave(7);
        await ctx.saveRobotStreamerIntegration();
        assert.deepStrictEqual(rs().availableRobots.map((r) => r.robot_id), ['55', '56'], 'Go Live: Mirror chat off (a local save) keeps the loaded robots');
        assert.strictEqual(rs().mirrorChat, false, 'the saved settings still apply');

        answer = localSave(7);
        await ctx.loadRobotStreamerIntegration();
        assert.strictEqual(rs().availableRobots.length, 2, 'Go Live: a reload whose refresh failed keeps the same slot\'s robots');

        answer = refreshedEmpty(7);
        await ctx.saveRobotStreamerIntegration();
        assert.strictEqual(rs().availableRobots.length, 0, 'Go Live: a refreshed, genuinely empty list empties the picker');

        answer = refreshedList(7);
        await ctx.loadRobotStreamerIntegration();
        slotId = 8;
        payload = { ...payload, managed_stream_id: 8 };
        answer = localSave(8);
        await ctx.loadRobotStreamerIntegration();
        assert.strictEqual(rs().availableRobots.length, 0, 'Go Live: another slot never inherits this slot\'s robots');
        await ctx.saveRobotStreamerIntegration();
        assert.strictEqual(rs().availableRobots.length, 0, 'Go Live: nor on a save there');
        console.log('OK Go Live keeps loaded robots across local saves, empties on a refreshed empty list');

        // dummy-replacement-no-refresh
        slotId = 7;
        payload = { ...payload, managed_stream_id: 7 };
        for (const [what, change] of Object.entries(REPLACED)) {
            for (const via of ['load', 'save']) {
                answer = refreshedList(7);
                await ctx.loadRobotStreamerIntegration();
                answer = replaced(7, change);
                await (via === 'load' ? ctx.loadRobotStreamerIntegration() : ctx.saveRobotStreamerIntegration());
                assert.strictEqual(rs().availableRobots.length, 0, `Go Live: ${what}, unrefreshed (${via}), never shows the former binding's robots`);
                answer = replaced(7, change);
                await ctx.loadRobotStreamerIntegration();
                assert.strictEqual(rs().availableRobots.length, 0, `Go Live: ${what}: nor on the next unrefreshed answer`);
            }
        }
        answer = withBinding(refreshedList(7), 'bindA');
        await ctx.loadRobotStreamerIntegration();
        answer = withBinding(localSave(7), 'bindA');
        await ctx.saveRobotStreamerIntegration();
        assert.strictEqual(rs().availableRobots.length, 2, 'Go Live: the same robots_binding keeps its robots');
        answer = withBinding(localSave(7), 'bindB');
        await ctx.loadRobotStreamerIntegration();
        assert.strictEqual(rs().availableRobots.length, 0, 'Go Live: another robots_binding (same visible fields) never inherits them');
        answer = refreshedList(7);
        await ctx.loadRobotStreamerIntegration();
        answer = { integration: { ...localSave(7).integration, has_token: false } };
        await ctx.loadRobotStreamerIntegration();
        assert.strictEqual(rs().availableRobots.length, 0, 'Go Live: a slot whose token is gone keeps no robots');
        console.log('OK Go Live: a replaced binding, unrefreshed, never shows the former binding\'s robots');
    }

    // ── Studio ───────────────────────────────────────────────────────────────
    {
        let answer = null;
        const calls = [];
        const select = { options: [], value: '', set innerHTML(_) { this.options = []; }, appendChild(o) { this.options.push(o); } };
        const container = {};
        const ctx = {
            console: { log() {}, warn() {} },
            Number, Array, Promise,
            api: async (url, opts) => { calls.push([url, opts?.method || 'GET']); return url.startsWith('/robotstreamer') ? answer : (url.startsWith('/restream/destinations') ? { destinations: [] } : null); },
            document: {
                getElementById: (id) => (id === 'ws-rs-rs-robot-select' ? select : id === 'bc-ws-restream-list' ? container : null),
                createElement: () => ({}),
            },
            toast() {}, _wsSetSlotRsStatus() {}, _wsRenderRestreamList() {}, _wsShowRestreamPlaces() {},
            _wsLoadOAuthStatus: async () => {}, _wsApplySlotRsToLiveStreams() {},
            _wsGetSlotRsFormData: () => ({ token: '', robot_input: '55', enabled: true, mirror_chat: false, managed_stream_id: 7 }),
            _wsState: { selectedId: 7 },
        };
        vm.createContext(ctx);
        const decl = (name) => { const m = new RegExp(`^let ${name} = [^;]+;`, 'm').exec(ws); assert.ok(m, `${name} must exist`); return m[0]; };
        vm.runInContext([
            decl('_wsSlotRsIntegration'), decl('_wsSlotRsFormRobots'),
            ...(/^let _wsSlotRsFormBinding = /m.test(ws) ? [decl('_wsSlotRsFormBinding')] : []),
            ...(/function _wsSlotRsBinding\(/.test(ws) ? [extract(ws, '_wsSlotRsBinding')] : []),
            ...['_wsSlotRsRobots', '_wsLoadRestreamDests', '_wsPopulateSlotRsRobotSelect', '_wsSaveSlotRs'].map((n) => extract(ws, n)),
            'globalThis.slotRs = () => _wsSlotRsIntegration;',
        ].join('\n'), ctx);
        const overlay = { removed: false, remove() { this.removed = true; } };

        answer = { exists: true, ...refreshedList(7) };
        await ctx._wsLoadRestreamDests(7);
        // The editor opens prefilled with the slot's robots.
        ctx._wsPopulateSlotRsRobotSelect(ctx.slotRs().available_robots, '55', ctx.slotRs());
        assert.strictEqual(select.options.length, 2, 'Studio opens with the slot\'s robots');

        answer = localSave(7);
        await ctx._wsSaveSlotRs(overlay);
        assert.ok(overlay.removed, 'the save went through');
        assert.deepStrictEqual(ctx.slotRs().available_robots.map((r) => r.robot_id), ['55', '56'], 'Studio: Mirror chat off (a local save) keeps the loaded robots');
        assert.strictEqual(calls.filter(([u, m]) => u === '/robotstreamer/integration' && m === 'PUT').length, 1, 'one save, nothing else asked of the server');

        // Re-opened after the save: the picker still lists them.
        ctx._wsPopulateSlotRsRobotSelect(ctx.slotRs().available_robots, '55', ctx.slotRs());
        assert.strictEqual(select.options.length, 2, 'Studio re-opens with the robots still listed');

        answer = { exists: true, ...localSave(7) };
        await ctx._wsLoadRestreamDests(7);
        assert.strictEqual(ctx.slotRs().available_robots.length, 2, 'Studio: a reload whose refresh failed keeps the same slot\'s robots');

        answer = refreshedEmpty(7);
        await ctx._wsSaveSlotRs(overlay);
        assert.strictEqual(ctx.slotRs().available_robots.length, 0, 'Studio: a refreshed, genuinely empty list empties the picker');

        answer = { exists: true, ...refreshedList(7) };
        await ctx._wsLoadRestreamDests(7);
        answer = { exists: true, ...localSave(8) };
        await ctx._wsLoadRestreamDests(8);
        assert.strictEqual(ctx.slotRs().available_robots.length, 0, 'Studio: another slot never inherits this slot\'s robots');
        console.log('OK Studio keeps loaded robots across local saves, empties on a refreshed empty list');

        // dummy-replacement-no-refresh
        const openEditor = () => ctx._wsPopulateSlotRsRobotSelect(ctx.slotRs()?.available_robots || [], ctx.slotRs()?.robot_id || '', ctx.slotRs());
        for (const [what, change] of Object.entries(REPLACED)) {
            answer = { exists: true, ...refreshedList(7) };
            await ctx._wsLoadRestreamDests(7);
            answer = { exists: true, ...replaced(7, change) };
            await ctx._wsLoadRestreamDests(7);
            assert.strictEqual(ctx.slotRs().available_robots.length, 0, `Studio: ${what}, unrefreshed (reload), never shows the former binding's robots`);

            answer = { exists: true, ...refreshedList(7) };
            await ctx._wsLoadRestreamDests(7);
            openEditor();
            assert.strictEqual(select.options.length, 2, 'the editor opens with the robots');
            answer = replaced(7, change);
            await ctx._wsSaveSlotRs(overlay);
            assert.strictEqual(ctx.slotRs().available_robots.length, 0, `Studio: ${what}, unrefreshed (save), never shows the former binding's robots`);
            openEditor();
            assert.strictEqual(select.options.length, 0, `Studio: ${what}: the re-opened editor lists none of them`);
        }
        // Robots the editor validated for one binding are not the saved one's.
        answer = { exists: true, ...refreshedList(7) };
        await ctx._wsLoadRestreamDests(7);
        openEditor();
        ctx._wsPopulateSlotRsRobotSelect(ROBOTS, '77', { ...refreshedList(7).integration, robot_id: '77', last_validated_at: '2026-12-22T11:00:00.000Z' });
        answer = localSave(7);
        await ctx._wsSaveSlotRs(overlay);
        assert.strictEqual(ctx.slotRs().available_robots.length, 0, 'Studio: robots validated for another binding are not kept for the saved one');

        answer = { exists: true, ...withBinding(refreshedList(7), 'bindA') };
        await ctx._wsLoadRestreamDests(7);
        openEditor();
        answer = withBinding(localSave(7), 'bindA');
        await ctx._wsSaveSlotRs(overlay);
        assert.strictEqual(ctx.slotRs().available_robots.length, 2, 'Studio: the same robots_binding keeps its robots');
        answer = { exists: true, ...withBinding(localSave(7), 'bindB') };
        await ctx._wsLoadRestreamDests(7);
        assert.strictEqual(ctx.slotRs().available_robots.length, 0, 'Studio: another robots_binding (same visible fields) never inherits them');
        console.log('OK Studio: a replaced binding, unrefreshed, never shows the former binding\'s robots');
    }
})().catch((err) => { console.error(err); process.exit(1); });
