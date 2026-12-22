/**
 * A background RobotStreamer refresh (the chat bridge's and the publish socket's) reads the
 * slot, waits on RobotStreamer, then writes the endpoints back. A save, robot change, relink
 * or removal that commits during that wait must win: the late refresh writes nothing over a
 * superseded binding (no restored account or robot, no re-enabled chat mirroring or
 * RobotStreamer, no recreated row) and its callers act on the slot as it is now. Both
 * completion orders, readers sharing one start and independent refreshes are covered.
 * Also: zero-padded robot IDs make one target, not several.
 *
 *   node test/rs-refresh-superseded.test.js
 */
'use strict';
const assert = require('assert');

process.env.NODE_ENV = 'test';
process.env.LIVE_DRILL = '1';
const quiet = console.log;
console.log = () => {};
console.warn = () => {};

const db = require('../server/db/database');
const rs = require('../server/integrations/robotstreamer-service');

const results = [];
const check = (name, cond) => { results.push([name, !!cond]); quiet(`${cond ? '✓' : '✗'} ${name}`); };

// Nothing leaves the process: the page load is a fixture, and its endpoints point at a closed port.
let pageName = 'R';   // the robot name the next unheld page load reports
const page = (robots = [{ robot_id: '11' }, { robot_id: '22' }], name = pageName) => ({
    status: 'ok', title_data: { robot_name: name, owner_name: 'owner', owner_id: 7 },
    chat_service: { host: '127.0.0.1', port: 9 }, rtc_sfu: { host: '127.0.0.1', port: 9 },
    robots: [{ robots }],
});
let held = null;   // the next page load waits here until released
rs.robotPageLoad = async () => {
    if (held) {
        const gate = held;
        held = null;
        gate.entered();
        // A held load can be released with its own page, or fail with an error.
        const reply = await gate.wait;
        if (reply instanceof Error) throw reply;
        if (reply) return reply;
    }
    return page();
};
const holdNextLoad = () => {
    const gate = {};
    gate.started = new Promise((resolve) => { gate.entered = resolve; });
    gate.wait = new Promise((resolve) => { gate.release = resolve; });
    held = gate;
    return gate;
};

const A = 'fixture-account-a', B = 'fixture-account-b';
const binding = (row) => !row ? null : [row.token, String(row.robot_id), Number(row.enabled), Number(row.mirror_chat)].join('|');

(async () => {
    // Zero-padded IDs: one target per robot, from the extractor and the cached roster alike.
    const padded = [{ robot_id: '011' }, { robot_id: 11 }, { robot_id: '0011' }, { robot_id: ' 11 ' }, { robot_id: '22' }];
    check('zero-padded robot IDs make one target',
        JSON.stringify(rs.extractAvailableRobots(page(padded)).map((r) => r.robot_id)) === '["11","22"]');

    await db.initDb();
    const raw = db.getDb();
    const runId = Date.now();
    await raw.prepare(`INSERT INTO users (id, username, display_name, email, password_hash, role) OVERRIDING SYSTEM VALUE
        VALUES (43, 'rsrefresh', 'rs refresh', 'rsrefresh@x', 'x', 'streamer') ON CONFLICT (id) DO NOTHING`).run();
    await db.ensureChannel(43);
    const chan = await db.getChannelByUserId(43);
    let slots = 0;
    const addSlot = async () => Number((await db.createManagedStream({ user_id: 43, channel_id: chan.id,
        slug: `rs-refresh-${runId}-${++slots}`, title: 'rs refresh', stream_key: `rs-refresh-${runId}-${slots}` })).lastInsertRowid);
    // A fresh slot bound to account A, robot 11, RobotStreamer and chat mirroring on, never validated.
    const boundSlot = async () => {
        const slot = await addSlot();
        await db.upsertRobotStreamerIntegration(43, { token: A, robot_id: '11', enabled: 1, mirror_chat: 1 }, slot);
        return slot;
    };
    const current = (slot) => db.getRobotStreamerIntegrationBySlot(43, slot);

    const mutations = [
        ['Save with chat mirroring off', (slot) => rs.upsertIntegration(43, { mirror_chat: false }, slot), `${A}|11|1|0`],
        ['Save with RobotStreamer off', (slot) => rs.upsertIntegration(43, { enabled: false }, slot), `${A}|11|0|1`],
        ['robot change', (slot) => rs.upsertIntegration(43, { robot_input: '22' }, slot), `${A}|22|1|1`],
        ['relink by token save', (slot) => rs.upsertIntegration(43, { token: B, robot_input: '11' }, slot), `${B}|11|1|1`],
        ['relink by login', (slot) => rs.writeIntegration(43, { token: B, owner_id: '8', owner_name: 'b' }, slot), `${B}|11|1|1`],
        ['removal', (slot) => rs.removeIntegration(43, slot), null],
        ['removal and relink of the same account', async (slot) => {
            await rs.removeIntegration(43, slot);
            await rs.writeIntegration(43, { token: A, robot_id: '11', enabled: 1, mirror_chat: 1 }, slot);
        }, `${A}|11|1|1`],
    ];

    for (const [name, mutate, expected] of mutations) {
        // Refresh completes after the change: it must write nothing and return the slot as it is now.
        let slot = await boundSlot();
        let gate = holdNextLoad();
        const late = rs.refreshIntegration(43, slot);
        await gate.started;
        await mutate(slot);
        const committed = await current(slot);
        gate.release();
        const returned = await late;
        const after = await current(slot);
        check(`late refresh after ${name} keeps the committed state`,
            binding(after) === expected && (after?.id ?? null) === (committed?.id ?? null)
            && (after?.chat_url || '') === (committed?.chat_url || '')
            && binding(returned) === expected && (returned?.id ?? null) === (committed?.id ?? null));

        // Refresh completes before the change: it writes, and the change still lands on top.
        slot = await boundSlot();
        const early = await rs.refreshIntegration(43, slot);
        await mutate(slot);
        check(`refresh before ${name} writes its endpoints and the change still wins`,
            early?.chat_url === 'wss://127.0.0.1:9/' && binding(early) === `${A}|11|1|1`
            && binding(await current(slot)) === expected);
    }

    // Independent readers: two refreshes of one slot overlap a change; neither writes over it.
    {
        const slot = await boundSlot();
        const first = holdNextLoad();
        const one = rs.refreshIntegration(43, slot);
        await first.started;
        const second = holdNextLoad();
        const two = rs.refreshIntegration(43, slot);
        await second.started;
        await rs.upsertIntegration(43, { mirror_chat: false }, slot);
        second.release();
        first.release();
        const [r1, r2] = await Promise.all([one, two]);
        check('independent overlapping refreshes both yield to the change',
            binding(await current(slot)) === `${A}|11|1|0` && binding(r1) === `${A}|11|1|0` && binding(r2) === `${A}|11|1|0`);
        // With nothing changed, overlapping refreshes both write the same endpoints.
        const quietSlot = await boundSlot();
        const [q1, q2] = await Promise.all([rs.refreshIntegration(43, quietSlot), rs.refreshIntegration(43, quietSlot)]);
        check('overlapping refreshes of an unchanged slot both return the stored endpoints',
            q1?.chat_url === 'wss://127.0.0.1:9/' && q2?.chat_url === 'wss://127.0.0.1:9/'
            && (await current(quietSlot)).chat_url === 'wss://127.0.0.1:9/');
    }

    // Shared readers: callers joined on one chat-bridge start. Save Off (or removal) during its
    // refresh must leave no bridge and must not switch mirroring back on.
    let streamId = 900000 + (runId % 50000);
    for (const [name, mutate, expected] of [
        ['Save with chat mirroring off', (slot) => rs.upsertIntegration(43, { mirror_chat: false }, slot), `${A}|11|1|0`],
        ['Save with RobotStreamer off', (slot) => rs.upsertIntegration(43, { enabled: false }, slot), `${A}|11|0|1`],
        ['removal', (slot) => rs.removeIntegration(43, slot), null],
    ]) {
        const slot = await boundSlot();
        const stream = { id: ++streamId, user_id: 43, managed_stream_id: slot, protocol: 'rtmp' };
        const gate = holdNextLoad();
        const starts = [rs.startForStream(stream), rs.startForStream(stream)];
        await gate.started;
        await mutate(slot);
        gate.release();
        const bridges = await Promise.all(starts);
        const bridged = rs.chatBridges.has(stream.id);
        rs.stopForStream(stream.id);
        check(`shared chat-bridge start after ${name} starts no bridge`,
            !bridged && bridges.every((b) => b == null) && binding(await current(slot)) === expected);
    }
    // ...and a relink during the shared start bridges to the account the slot holds now.
    {
        const slot = await boundSlot();
        const stream = { id: ++streamId, user_id: 43, managed_stream_id: slot, protocol: 'rtmp' };
        const gate = holdNextLoad();
        const starts = [rs.startForStream(stream), rs.startForStream(stream)];
        await gate.started;
        await rs.upsertIntegration(43, { token: B, robot_input: '22' }, slot);
        gate.release();
        const [b1, b2] = await Promise.all(starts);
        rs.stopForStream(stream.id);
        check('shared chat-bridge start after a relink uses the current account',
            b1 && b1 === b2 && b1.token === B && b1.robotId === '22' && binding(await current(slot)) === `${B}|22|1|1`);
    }

    // The publish socket's refresh: disabled or removed meanwhile closes it, and nothing is restored.
    for (const [name, mutate, expected] of [
        ['Save with RobotStreamer off', (slot) => rs.upsertIntegration(43, { enabled: false }, slot), `${A}|11|0|1`],
        ['removal', (slot) => rs.removeIntegration(43, slot), null],
    ]) {
        const slot = await boundSlot();
        const stream = { id: ++streamId, user_id: 43, managed_stream_id: slot };
        const closed = [];
        const ws = { readyState: 1, on() {}, send() {}, close: (code, reason) => { closed.push([code, reason]); ws.readyState = 3; } };
        const gate = holdNextLoad();
        const handled = rs._handlePublishConnection(ws, {}, { user: { id: 43 }, stream, integration: await current(slot) });
        await gate.started;
        await mutate(slot);
        gate.release();
        await handled;
        rs._activePublish.delete(stream.id);
        check(`publish refresh after ${name} closes the socket and restores nothing`,
            closed.length === 1 && closed[0][0] === 1011 && binding(await current(slot)) === expected);
    }

    // current-binding-and-both-orders: older metadata and ordinary refresh failures keep the
    // slot's current saved binding, and retired work never overwrites it, in either order.
    {
        const named = (name) => page(undefined, name);
        // A validated save commits newer metadata while an older refresh waits: the save wins.
        let slot = await boundSlot();
        let gate = holdNextLoad();
        let late = rs.refreshIntegration(43, slot);
        await gate.started;
        pageName = 'newer';
        await rs.upsertIntegration(43, { robot_input: '11' }, slot);
        pageName = 'R';
        gate.release(named('older'));
        let returned = await late;
        check('current-binding-and-both-orders: an older refresh does not overwrite a newer validated save',
            (await current(slot)).stream_name === 'newer' && returned?.stream_name === 'newer');
        // ...and in the other order the save simply lands on top.
        slot = await boundSlot();
        gate = holdNextLoad();
        late = rs.refreshIntegration(43, slot);
        await gate.started;
        gate.release(named('older'));
        await late;
        pageName = 'newer';
        await rs.upsertIntegration(43, { robot_input: '11' }, slot);
        pageName = 'R';
        check('current-binding-and-both-orders: a refresh before the save is replaced by the save',
            (await current(slot)).stream_name === 'newer');

        // Two refreshes read the same row; whichever finishes second is retired, in both orders.
        for (const order of [['first', 'second'], ['second', 'first']]) {
            slot = await boundSlot();
            const g1 = holdNextLoad();
            const one = rs.refreshIntegration(43, slot);
            await g1.started;
            const g2 = holdNextLoad();
            const two = rs.refreshIntegration(43, slot);
            await g2.started;
            const gates = { first: [g1, one], second: [g2, two] };
            const [winnerGate, winner] = gates[order[0]];
            const [loserGate, loser] = gates[order[1]];
            winnerGate.release(named(order[0]));
            const won = await winner;
            loserGate.release(named(order[1]));
            const lost = await loser;
            const after = await current(slot);
            check(`current-binding-and-both-orders: refresh "${order[0]}" commits, the later "${order[1]}" is retired`,
                after.stream_name === order[0] && won?.stream_name === order[0] && lost?.stream_name === order[0]
                && after.last_validated_at === won.last_validated_at && binding(after) === `${A}|11|1|1`);
        }

        // A provider failure sent as HTTP 200 is a failed refresh: the saved endpoints stay.
        slot = await boundSlot();
        const validated = await rs.refreshIntegration(43, slot);
        gate = holdNextLoad();
        late = rs.refreshIntegration(43, slot).then(() => 'wrote', (err) => err);
        await gate.started;
        gate.release({ status: 'error', error: 'robot page unavailable' });
        const outcome = await late;
        const kept = await current(slot);
        check('current-binding-and-both-orders: an error page fails the refresh and keeps the saved row',
            outcome instanceof Error && kept.chat_url === validated.chat_url && kept.rtc_sfu_url === validated.rtc_sfu_url
            && kept.stream_name === validated.stream_name && kept.last_validated_at === validated.last_validated_at
            && binding(kept) === `${A}|11|1|1`);

        // The publish socket: a refresh that fails after the slot changed continues with the
        // slot's current row (or stops), never with the row read before the refresh.
        const logged = [];
        console.log = (...args) => logged.push(args.join(' '));
        for (const [name, mutate, expectRoom] of [
            ['nothing changed', async () => {}, '11'],
            ['robot change', (s) => rs.upsertIntegration(43, { robot_input: '22' }, s), '22'],
            ['Save with RobotStreamer off', (s) => rs.upsertIntegration(43, { enabled: false }, s), null],
            ['removal', (s) => rs.removeIntegration(43, s), null],
        ]) {
            slot = await boundSlot();
            await rs.refreshIntegration(43, slot);   // endpoints saved, as a working slot has
            const before = await current(slot);
            const stream = { id: ++streamId, user_id: 43, managed_stream_id: slot };
            const closed = [];
            const ws = { readyState: 1, on() {}, send() {}, close: (code, reason) => { closed.push([code, String(reason)]); ws.readyState = 3; } };
            gate = holdNextLoad();
            logged.length = 0;
            const handled = rs._handlePublishConnection(ws, {}, { user: { id: 43 }, stream,
                integration: { ...before, last_validated_at: null } });   // stale: it refreshes
            await gate.started;
            await mutate(slot);
            gate.release(new Error('RobotStreamer API timed out'));
            await handled;
            rs._activePublish.delete(stream.id);
            const upstream = logged.find((line) => line.includes('Connecting upstream:'));
            const room = upstream ? new URL(upstream.split('Connecting upstream:')[1].trim()).searchParams.get('roomId') : null;
            check(`current-binding-and-both-orders: publish refresh fails after ${name}: ${expectRoom ? `robot ${expectRoom}` : 'nothing'} is published`,
                expectRoom ? room === expectRoom : (!upstream && closed.length === 1 && closed[0][0] === 1011));
        }
        console.log = () => {};
    }

    const failed = results.filter(([, ok]) => !ok);
    quiet(failed.length ? `\n${failed.length} failed` : '\nall passed');
    process.exit(failed.length ? 1 : 0);
})().catch((e) => { quiet('ERR', e); process.exit(1); });
